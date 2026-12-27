import { Buffer } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { decodeAuditBatch, encodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import wrangler from '../wrangler.jsonc?raw';
import worker from '../src';
import type { Env } from '../src/env';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { UNKNOWN_STREAM_OBJECT } from '../src/dos/stream/dead-letter-backup';
import {
  ARCHIVE_RETRY_BASE_SECONDS,
  DEAD_LETTER_RETRY_SECONDS,
  FINAL_DLQ_ATTEMPT,
  MESSAGE_CONCURRENCY,
  archiveRetryDelaySeconds,
} from '../src/queue';
import { deadLetterKey, gzipText } from '../src/relay/archive';
import { directBatchKey } from '../src/relay/direct-archive';
import { canonicalJson } from '../src/relay/canonical';
import { auditBatch, captureLogs, env, listObjectKeys, uniqueStream } from './helpers';

const AXIOM_PREFIX = 'https://axiom.test/';
const SYNTHETIC_CANARY = 'SYNTHETIC_CANARY_AUDIT_RELAY_DEAD_LETTER_7a3f';

/** A wire body whose gzip comment and duplicate member carry a canary the parsed batch drops. */
function wireWithDiscardedCanary(batch: AuditBatch): Uint8Array {
  const json = `{"stream":"discarded.${SYNTHETIC_CANARY}",${JSON.stringify(batch).slice(1)}`;
  const gzip = gzipSync(json);
  gzip[3] |= 0x10; // RFC 1952 FCOMMENT; payload and CRC32 are unchanged.
  return Buffer.concat([
    gzip.subarray(0, 10),
    Buffer.from(`${SYNTHETIC_CANARY}\0`),
    gzip.subarray(10),
  ]);
}

async function canonicalGzip(batch: AuditBatch): Promise<Uint8Array<ArrayBuffer>> {
  return gzipText(canonicalJson(batch));
}

/** Parses JSONC (comments and trailing commas) without altering string contents. */
function parseJsonc(source: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (inString) {
      out += char;
      if (char === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      while (next < source.length && /\s/.test(source[next]!)) next += 1;
      if (source[next] === '}' || source[next] === ']') continue;
    }
    out += char;
  }
  return JSON.parse(out);
}

type AxiomPost = { url: string; ids: string[]; events: unknown[] };

/** An Axiom sink that records every posted event body and answers through `respond`. */
function axiomSink(respond: (post: AxiomPost, index: number) => Response, trace?: string[]) {
  const posts: AxiomPost[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(AXIOM_PREFIX)) {
      posts.push({ url, ids: [], events: [] });
      return new Response('unexpected sink', { status: 500 });
    }
    const rawBody = typeof init?.body === 'string' ? init.body : '[]';
    const events = JSON.parse(rawBody) as { id: string }[];
    const post = { url, ids: events.map(event => event.id), events };
    posts.push(post);
    trace?.push(`axiom:${post.ids.join(',')}`);
    return respond(post, posts.length - 1);
  };
  return { impl, posts };
}

/** Axiom's legacy ingest receipt; the hot path requires both counts to prove the whole batch. */
function receipt(ingested: number, failed = 0): Response {
  return Response.json({ ingested, failed, failures: [], processedBytes: 1, blocksCreated: 1 });
}

type R2Counters = {
  attempts: number;
  conditional: number;
  written: number;
  existing: number;
  open: number;
  mostOpen: number;
};

function emptyCounters(): R2Counters {
  return { attempts: 0, conditional: 0, written: 0, existing: 0, open: 0, mostOpen: 0 };
}

/**
 * The real Workerd R2 bucket with its conditional PUTs counted. A valid delivery must use only
 * create-only PUTs, so `conditional === attempts`; a null result is an existing object.
 */
type RegistryCounts = {
  getByName: number;
  noteAxiomAcked: number;
  noteAxiomAckedBatch: number;
};

/** Counts RegistryDO stub lookups and ack RPC calls made by the queue delivery path. */
function instrumentRegistry(
  target: Env,
  counts: RegistryCounts,
  ackFailure: 'none' | 'before' | 'after' = 'none'
): Env {
  const binding = new Proxy(target.AUDIT_REGISTRY, {
    get(inner, property) {
      if (property === 'getByName') {
        return (...args: Parameters<typeof inner.getByName>) => {
          counts.getByName += 1;
          const stub = inner.getByName(...args);
          return new Proxy(stub, {
            get(stubTarget, method) {
              if (method === 'noteAxiomAcked' || method === 'noteAxiomAckedBatch') {
                const call = Reflect.get(stubTarget, method, stubTarget);
                if (typeof call === 'function') {
                  return (...callArgs: unknown[]) => {
                    if (method === 'noteAxiomAcked') counts.noteAxiomAcked += 1;
                    else {
                      counts.noteAxiomAckedBatch += 1;
                      if (ackFailure === 'before') {
                        return Promise.reject(new Error('registry ack unavailable'));
                      }
                    }
                    const result = (call as (...args: unknown[]) => unknown)(...callArgs);
                    if (method === 'noteAxiomAckedBatch' && ackFailure === 'after') {
                      return Promise.resolve(result).then(() => {
                        throw new Error('registry ack response lost');
                      });
                    }
                    return result;
                  };
                }
              }
              const value = Reflect.get(stubTarget, method, stubTarget);
              return typeof value === 'function' ? value.bind(stubTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
  return { ...target, AUDIT_REGISTRY: binding };
}

function instrumentR2(target: Env, counters: R2Counters, trace?: string[]): Env {
  const bucket = {
    ...target.AUDIT_ARCHIVE,
    put: async (...args: Parameters<R2Bucket['put']>) => {
      counters.attempts += 1;
      trace?.push('r2');
      const options = args[2];
      if (options?.onlyIf instanceof Headers && options.onlyIf.get('if-none-match') === '*') {
        counters.conditional += 1;
      }
      counters.open += 1;
      counters.mostOpen = Math.max(counters.mostOpen, counters.open);
      try {
        const stored = await target.AUDIT_ARCHIVE.put(...args);
        if (stored === null) counters.existing += 1;
        else counters.written += 1;
        return stored;
      } finally {
        counters.open -= 1;
      }
    },
  };
  return {
    ...target,
    AUDIT_ARCHIVE: bucket,
    // Any use of a stream object fails the delivery under test with the exact call site.
    AUDIT_STREAM: new Proxy(target.AUDIT_STREAM, {
      get() {
        throw new Error('StreamDO must not be called by the direct hot path');
      },
    }),
  };
}

type DeliveryMessage = { body: unknown; attempts: number; id?: string };

/** Records ack/retry marks on the real messages, then forwards to the pool's own message. */
function tracedBatch(batch: MessageBatch<unknown>, order: string[]): MessageBatch<unknown> {
  const forwarded = batch.messages.map(
    message =>
      new Proxy(message, {
        get(inner, property) {
          if (property === 'ack') {
            return () => {
              order.push(`ack:${inner.id}`);
              inner.ack();
            };
          }
          if (property === 'retry') {
            return (options?: { delaySeconds?: number }) => {
              order.push(`retry:${inner.id}:${options?.delaySeconds ?? 'default'}`);
              inner.retry(options);
            };
          }
          const value = Reflect.get(inner, property, inner);
          return typeof value === 'function' ? value.bind(inner) : value;
        },
      })
  );
  return new Proxy(batch, {
    get(inner, property) {
      if (property === 'messages') return forwarded;
      const value = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
}

async function runDelivery(
  queue: string,
  messages: DeliveryMessage[],
  target: Env = env,
  order: string[] = []
) {
  const batch = createMessageBatch(
    queue,
    messages.map(message => ({
      id: message.id ?? crypto.randomUUID(),
      timestamp: new Date(),
      attempts: message.attempts,
      body: message.body,
    }))
  );
  const ctx = createExecutionContext();
  await worker.queue?.(tracedBatch(batch, order), target);
  await waitOnExecutionContext(ctx);
  return { batch, result: await getQueueResult(batch, ctx), order };
}

async function encoded(batch: AuditBatch): Promise<ArrayBuffer> {
  const bytes = await encodeAuditBatch(batch);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function readDirect(key: string): Promise<AuditBatch> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  if (!object) throw new Error(`object ${key} missing`);
  return decodeAuditBatch(new Uint8Array(await object.arrayBuffer()));
}

async function stash(key: string): Promise<Uint8Array> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  if (!object) throw new Error(`object ${key} missing`);
  return new Uint8Array(await object.arrayBuffer());
}

describe('audit-relay direct hot path', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('persists all ack receipts for one queue delivery in a single RegistryDO RPC', async () => {
    const batches = [
      auditBatch(1, 2, uniqueStream('batch-ack-a')),
      auditBatch(1, 2, uniqueStream('batch-ack-b')),
      auditBatch(1, 2, uniqueStream('batch-ack-c')),
    ];
    const bodies = await Promise.all(batches.map(encoded));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const registry: RegistryCounts = {
      getByName: 0,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 0,
    };

    const { result } = await runDelivery(
      'kilo-audit',
      bodies.map(body => ({ body, attempts: 1 })),
      instrumentRegistry(instrumentR2(env, emptyCounters()), registry)
    );

    expect(result.explicitAcks).toHaveLength(3);
    expect(result.retryMessages).toEqual([]);
    expect(registry).toEqual({
      getByName: 1,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 1,
    });
    const registryStub = getRegistryDOStub(env);
    const acked = await runInDurableObject(registryStub, async (_instance, state) => {
      const rows = [];
      for (const batch of batches) {
        rows.push(await state.storage.get(`axiom_acked:${batch.stream}`));
      }
      return rows;
    });
    expect(acked).toEqual([
      expect.objectContaining({ through: 2 }),
      expect.objectContaining({ through: 2 }),
      expect.objectContaining({ through: 2 }),
    ]);
  });

  it('retries every message in the delivery when the batched ack RPC fails', async () => {
    const batches = [
      auditBatch(1, 2, uniqueStream('ack-rpc-fail-a')),
      auditBatch(1, 2, uniqueStream('ack-rpc-fail-b')),
    ];
    const bodies = await Promise.all(batches.map(encoded));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const registry: RegistryCounts = {
      getByName: 0,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 0,
    };

    const { result } = await runDelivery(
      'kilo-audit',
      bodies.map(body => ({ body, attempts: 1 })),
      instrumentRegistry(instrumentR2(env, emptyCounters()), registry, 'before')
    );

    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toHaveLength(2);
    expect(registry).toEqual({
      getByName: 1,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 1,
    });
    expect(sink.posts).toHaveLength(2);
    for (const batch of batches) {
      expect(await listObjectKeys(`streams/${batch.stream}/batches/`)).toHaveLength(1);
      const ack = await runInDurableObject(getRegistryDOStub(env), (_instance, state) =>
        state.storage.get(`axiom_acked:${batch.stream}`)
      );
      expect(ack).toBeUndefined();
    }
  });

  it('settles redelivered messages after the batched ack RPC commits but loses its response', async () => {
    const stream = uniqueStream('ack-partial-commit');
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const first = auditBatch(1, 1, stream);
    const firstDelivery = await runDelivery('kilo-audit', [
      { body: await encoded(first), attempts: 1 },
    ]);
    expect(firstDelivery.result.retryMessages).toEqual([]);
    expect(firstDelivery.result.explicitAcks).toHaveLength(1);

    const batch = auditBatch(2, 3, stream);
    const body = await encoded(batch);
    const registry: RegistryCounts = {
      getByName: 0,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 0,
    };
    const failed = await runDelivery(
      'kilo-audit',
      [{ body, attempts: 1 }],
      instrumentRegistry(instrumentR2(env, emptyCounters()), registry, 'after')
    );
    expect(failed.result.explicitAcks).toEqual([]);
    expect(failed.result.retryMessages).toHaveLength(1);

    const registryStub = getRegistryDOStub(env);
    const committed = await runInDurableObject(registryStub, async (_instance, state) => ({
      ack: await state.storage.get<{ through: number }>(`axiom_acked:${stream}`),
      receipt: await state.storage.get(`axiom_receipt:${stream}:2:3`),
    }));
    expect(committed.ack).toMatchObject({ through: 3 });
    expect(committed.receipt).toEqual({
      digest: await sha256Hex(canonicalJson(batch)),
      key: await directBatchKey(stream, batch),
      ackedAt: expect.any(Number),
    });

    const logs = captureLogs();
    const messageId = failed.batch.messages[0].id;
    const redelivered = await runDelivery('kilo-audit', [{ body, attempts: 2, id: messageId }]);
    expect(redelivered.result.explicitAcks).toEqual([messageId]);
    expect(redelivered.result.retryMessages).toEqual([]);
    expect(logs.events()).not.toContain('audit_relay.ack_conflict');
    const receipts = await runInDurableObject(registryStub, async (_instance, state) => [
      ...(await state.storage.list({ prefix: `axiom_receipt:${stream}:` })).keys(),
    ]);
    expect(receipts.sort()).toEqual([`axiom_receipt:${stream}:1:1`, `axiom_receipt:${stream}:2:3`]);
  });

  it('final DLQ attempt acks as dead_letter_axiom_owed when the batched ack RPC fails', async () => {
    const stream = uniqueStream('ack-rpc-fail-final');
    const body = await encoded(auditBatch(1, 1, stream));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();
    const registry: RegistryCounts = {
      getByName: 0,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 0,
    };

    const { batch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body, attempts: 101 }],
      instrumentRegistry(instrumentR2(env, emptyCounters()), registry, 'before')
    );

    expect(result.explicitAcks).toEqual([batch.messages[0].id]);
    expect(result.retryMessages).toEqual([]);
    expect(registry).toEqual({
      getByName: 1,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 1,
    });
    expect(logs.events()).toContain('audit_relay.dead_letter_axiom_owed');
    expect(sink.posts).toHaveLength(1);
  });

  it('settles a mixed delivery per entry: conflict quarantines, valid acks, overflow retries', async () => {
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const conflictStream = uniqueStream('mixed-conflict');
    const validStream = uniqueStream('mixed-valid');
    const overflowStream = uniqueStream('mixed-overflow');
    const original = auditBatch(1, 2, conflictStream);
    await runDelivery('kilo-audit', [{ body: await encoded(original), attempts: 1 }]);
    const registryStub = getRegistryDOStub(env);
    await runInDurableObject(registryStub, (_instance, state) =>
      state.storage.put(`axiom_acked:${overflowStream}`, {
        through: 1,
        ahead: Array.from({ length: 64 }, (_, index) => {
          const seq = 3 + index * 2;
          return [seq, seq];
        }),
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
      })
    );
    const conflict = auditBatch(1, 2, conflictStream);
    expect(canonicalJson(conflict)).not.toBe(canonicalJson(original));
    const valid = auditBatch(1, 2, validStream);
    const overflow = auditBatch(131, 131, overflowStream);
    const [conflictBody, validBody, overflowBody] = await Promise.all([
      encoded(conflict),
      encoded(valid),
      encoded(overflow),
    ]);
    const logs = captureLogs();
    const registry: RegistryCounts = {
      getByName: 0,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 0,
    };

    const { batch, result } = await runDelivery(
      'kilo-audit',
      [
        { body: conflictBody, attempts: 1 },
        { body: validBody, attempts: 1 },
        { body: overflowBody, attempts: 1 },
      ],
      instrumentRegistry(instrumentR2(env, emptyCounters()), registry)
    );

    expect(registry).toEqual({
      getByName: 1,
      noteAxiomAcked: 0,
      noteAxiomAckedBatch: 1,
    });
    expect(result.explicitAcks).toHaveLength(2);
    expect(result.explicitAcks).toEqual(
      expect.arrayContaining([batch.messages[0].id, batch.messages[1].id])
    );
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[2].id }),
    ]);
    expect(logs.events()).toContain('audit_relay.dead_letter_given_up');
    expect(logs.events()).toContain('audit_relay.batch_delivery_failed');
    const stored = await runInDurableObject(registryStub, async (_instance, state) => ({
      conflictAck: await state.storage.get<{ through: number }>(`axiom_acked:${conflictStream}`),
      conflictReceipt: await state.storage.get(`axiom_receipt:${conflictStream}:1:2`),
      validAck: await state.storage.get<{ through: number }>(`axiom_acked:${validStream}`),
      overflowAck: await state.storage.get<{ through: number; ahead: [number, number][] }>(
        `axiom_acked:${overflowStream}`
      ),
    }));
    expect(stored.conflictAck).toMatchObject({ through: 2 });
    expect(stored.conflictReceipt).toEqual({
      digest: await sha256Hex(canonicalJson(original)),
      key: await directBatchKey(conflictStream, original),
      ackedAt: expect.any(Number),
    });
    expect(stored.validAck).toMatchObject({ through: 2 });
    expect(stored.overflowAck).toMatchObject({ through: 1 });
    expect(stored.overflowAck?.ahead).toHaveLength(64);
  });

  it('writes out-of-order batches as immutable R2 objects and acks each after its sinks', async () => {
    const first = uniqueStream('oorder-a');
    const second = uniqueStream('oorder-b');
    const batches = [
      auditBatch(5, 6, first),
      auditBatch(1, 2, second),
      auditBatch(3, 4, first),
      auditBatch(1, 2, first),
      auditBatch(5, 6, second),
      auditBatch(3, 4, second),
    ];
    const bodies = await Promise.all(batches.map(encoded));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const counters = emptyCounters();

    const { result } = await runDelivery(
      'kilo-audit',
      bodies.map(body => ({ body, attempts: 1 })),
      instrumentR2(env, counters)
    );

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(6);
    expect(counters).toMatchObject({ attempts: 6, conditional: 6, written: 6, existing: 0 });
    expect(sink.posts).toHaveLength(6);
    for (const stream of [first, second]) {
      const keys = await listObjectKeys(`streams/${stream}/batches/`);
      const expected = await Promise.all(
        batches
          .filter(batch => batch.stream === stream)
          .sort((left, right) => left.fromSeq - right.fromSeq)
          .map(batch => directBatchKey(stream, batch))
      );
      expect(keys).toEqual(expected);
    }
    for (const batch of batches) {
      const key = await directBatchKey(batch.stream, batch);
      expect(await readDirect(key)).toEqual(batch);
    }
  });

  it('writes R2 and Axiom before acking; no ack on a failed sink and the same ids retry', async () => {
    const stream = uniqueStream('ack-order');
    const batch = auditBatch(1, 2, stream);
    const body = await encoded(batch);
    const counters = emptyCounters();
    const order: string[] = [];
    const target = instrumentR2(env, counters, order);
    const ids = batch.events.map(event => event.id);
    const posted = `axiom:${ids.join(',')}`;

    const good = axiomSink(post => receipt(post.ids.length), order);
    vi.stubGlobal('fetch', good.impl);
    const first = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target, order);
    expect(order).toHaveLength(3);
    expect(order.slice(0, 2).sort()).toEqual(['r2', posted].sort());
    expect(order[2]).toBe(`ack:${first.batch.messages[0].id}`);

    const down = axiomSink(() => new Response('down', { status: 503 }), order);
    vi.stubGlobal('fetch', down.impl);
    const second = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target, order);
    expect(second.result.explicitAcks).toEqual([]);
    expect(second.result.retryMessages).toEqual([
      expect.objectContaining({ msgId: second.batch.messages[0].id }),
    ]);

    vi.stubGlobal('fetch', good.impl);
    const recovered = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target, order);
    expect(recovered.result.explicitAcks).toHaveLength(1);
    expect(order).toHaveLength(9);
    const terminals = [
      `ack:${first.batch.messages[0].id}`,
      `retry:${second.batch.messages[0].id}:60`,
      `ack:${recovered.batch.messages[0].id}`,
    ];
    for (const [index, terminal] of terminals.entries()) {
      const entries = order.slice(index * 3, index * 3 + 3);
      expect(entries.slice(0, 2).sort()).toEqual(['r2', posted].sort());
      expect(entries[2]).toBe(terminal);
    }
    expect(counters).toMatchObject({ attempts: 3, written: 1, existing: 2 });
    // Every attempt posted the same CloudEvent ids; the reader dedupes at query time on `id`.
    expect(good.posts).toHaveLength(2);
    for (const post of good.posts) expect(post.ids).toEqual(ids);
    expect(down.posts).toHaveLength(1);
    expect(down.posts[0].ids).toEqual(ids);
  });

  it('starts the R2 archive write and Axiom ingest concurrently', async () => {
    const stream = uniqueStream('overlap');
    const batch = auditBatch(1, 2, stream);
    const body = await encoded(batch);
    let signalAxiomStart!: () => void;
    const axiomStarted = new Promise<boolean>(resolve => {
      signalAxiomStart = () => resolve(true);
    });
    let signalR2Start!: () => void;
    const r2Started = new Promise<void>(resolve => {
      signalR2Start = resolve;
    });
    let r2PutOpen = false;
    let axiomStartedWhileR2Open = false;
    const bucket = env.AUDIT_ARCHIVE;
    const target: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...bucket,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          r2PutOpen = true;
          signalR2Start();
          try {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                axiomStarted,
                new Promise<boolean>(resolve => {
                  timer = setTimeout(() => resolve(false), 100);
                }),
              ]);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
            return await bucket.put(...args);
          } finally {
            r2PutOpen = false;
          }
        },
      },
    };
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      await r2Started;
      if (r2PutOpen) axiomStartedWhileR2Open = true;
      signalAxiomStart();
      return sink.impl(input, init);
    });

    const { result } = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target);

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(sink.posts).toHaveLength(1);
    expect(axiomStartedWhileR2Open).toBe(true);
  });

  it('processes a full main-queue delivery in one concurrent wave', async () => {
    const batches = Array.from({ length: MESSAGE_CONCURRENCY }, (_, index) =>
      auditBatch(index * 2 + 1, index * 2 + 2, uniqueStream(`wave-${index}`))
    );
    const bodies = await Promise.all(batches.map(encoded));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    let open = 0;
    let mostOpen = 0;
    let release!: () => void;
    const allOpen = new Promise<void>(resolve => {
      release = resolve;
    });
    const target: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          open += 1;
          mostOpen = Math.max(mostOpen, open);
          if (open === bodies.length) release();
          try {
            await Promise.race([allOpen, new Promise<void>(resolve => setTimeout(resolve, 250))]);
            return await env.AUDIT_ARCHIVE.put(...args);
          } finally {
            open -= 1;
          }
        },
      },
    };

    const { result } = await runDelivery(
      'kilo-audit',
      bodies.map(body => ({ body, attempts: 1 })),
      target
    );

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(MESSAGE_CONCURRENCY);
    expect(MESSAGE_CONCURRENCY).toBe(10);
    expect(mostOpen).toBe(MESSAGE_CONCURRENCY);
  });

  it('bounds a larger dead-letter delivery to MESSAGE_CONCURRENCY concurrent writes', async () => {
    const total = MESSAGE_CONCURRENCY * 2;
    const batches = Array.from({ length: total }, (_, index) =>
      auditBatch(index * 2 + 1, index * 2 + 2, uniqueStream(`dlq-wave-${index}`))
    );
    const bodies = await Promise.all(batches.map(encoded));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    let open = 0;
    let mostOpen = 0;
    let release!: () => void;
    const enoughOpen = new Promise<void>(resolve => {
      release = resolve;
    });
    const target: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          open += 1;
          mostOpen = Math.max(mostOpen, open);
          if (open === MESSAGE_CONCURRENCY) release();
          try {
            await Promise.race([
              enoughOpen,
              new Promise<void>(resolve => setTimeout(resolve, 250)),
            ]);
            return await env.AUDIT_ARCHIVE.put(...args);
          } finally {
            open -= 1;
          }
        },
      },
    };

    const { result } = await runDelivery(
      'kilo-audit-dlq',
      bodies.map(body => ({ body, attempts: 1 })),
      target
    );

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(total);
    expect(mostOpen).toBe(MESSAGE_CONCURRENCY);
  });

  it('matches MESSAGE_CONCURRENCY to the largest main-queue batch size in wrangler.jsonc', () => {
    type Consumer = { queue: string; max_batch_size: number };
    type Queues = { queues?: { consumers?: Consumer[] } };
    const config = parseJsonc(wrangler) as Queues & { env?: { local?: Queues } };
    const consumers = [
      ...(config.queues?.consumers ?? []),
      ...(config.env?.local?.queues?.consumers ?? []),
    ];
    const main = consumers.filter(consumer => !consumer.queue.endsWith('-dlq'));

    expect(main.length).toBeGreaterThan(0);
    expect(Math.max(...main.map(consumer => consumer.max_batch_size))).toBe(MESSAGE_CONCURRENCY);
    for (const consumer of main) {
      expect(consumer.max_batch_size, consumer.queue).toBeLessThanOrEqual(MESSAGE_CONCURRENCY);
    }
  });

  it('matches queue retry policy constants to every wrangler.jsonc consumer', () => {
    type Consumer = {
      queue: string;
      max_retries: number;
      retry_delay: number;
      dead_letter_queue?: string;
    };
    type Queues = { queues?: { consumers?: Consumer[] } };
    const config = parseJsonc(wrangler) as Queues & { env?: { local?: Queues } };
    const production = config.queues?.consumers ?? [];
    const local = config.env?.local?.queues?.consumers ?? [];
    const consumers = [...production, ...local];
    const productionMain = production.filter(consumer => !consumer.queue.endsWith('-dlq'));
    const productionDeadLetters = production.filter(consumer => consumer.queue.endsWith('-dlq'));
    const deadLetters = consumers.filter(consumer => consumer.queue.endsWith('-dlq'));
    const productionDeadLettersByQueue = new Map(
      productionDeadLetters.map(consumer => [consumer.queue, consumer])
    );

    expect(productionMain.length).toBeGreaterThan(0);
    for (const consumer of productionMain) {
      expect(consumer.retry_delay, consumer.queue).toBe(ARCHIVE_RETRY_BASE_SECONDS);
      expect(consumer.dead_letter_queue, consumer.queue).toBeDefined();
      const deadLetter = productionDeadLettersByQueue.get(consumer.dead_letter_queue!);
      expect(deadLetter, `${consumer.queue} -> ${consumer.dead_letter_queue}`).toBeDefined();
    }
    expect(deadLetters.length).toBeGreaterThan(0);
    for (const consumer of deadLetters) {
      expect(consumer.max_retries + 1, consumer.queue).toBe(FINAL_DLQ_ATTEMPT);
      expect(consumer.retry_delay, consumer.queue).toBe(DEAD_LETTER_RETRY_SECONDS);
    }
    const referencedDeadLetters = new Set(
      productionMain.flatMap(consumer =>
        consumer.dead_letter_queue ? [consumer.dead_letter_queue] : []
      )
    );
    expect(productionDeadLetters.length).toBeGreaterThan(0);
    for (const consumer of productionDeadLetters) {
      expect(referencedDeadLetters.has(consumer.queue), consumer.queue).toBe(true);
    }
  });

  it.each([
    { queue: 'kilo-audit', attempts: 2, delay: archiveRetryDelaySeconds(2) },
    { queue: 'kilo-audit-dlq', attempts: 101, delay: 900 },
  ])(
    'leaves a failed R2 write unacked on $queue even while Axiom is attempted',
    async ({ queue, attempts, delay }) => {
      const stream = uniqueStream('primary-put-fail');
      const body = await encoded(auditBatch(1, 2, stream));
      const sink = axiomSink(post => receipt(post.ids.length));
      vi.stubGlobal('fetch', sink.impl);
      const counters = emptyCounters();
      const target: Env = {
        ...instrumentR2(env, counters),
        AUDIT_ARCHIVE: {
          ...env.AUDIT_ARCHIVE,
          head: env.AUDIT_ARCHIVE.head.bind(env.AUDIT_ARCHIVE),
          put: async () => {
            throw new Error('r2 unavailable');
          },
        },
      };

      const order: string[] = [];
      const { batch, result } = await runDelivery(queue, [{ body, attempts }], target, order);

      if (queue === 'kilo-audit-dlq' && attempts >= 101) {
        // Terminal: the queue will never offer it again, so the drop is acked and
        // logged as its own event instead of one more retryable failure.
        expect(result.explicitAcks).toEqual([batch.messages[0].id]);
        expect(result.retryMessages).toEqual([]);
        expect(order).toEqual([`ack:${batch.messages[0].id}`]);
      } else {
        expect(result.explicitAcks).toEqual([]);
        expect(result.retryMessages).toEqual([
          expect.objectContaining({ msgId: batch.messages[0].id }),
        ]);
        expect(order).toEqual([`retry:${batch.messages[0].id}:${delay}`]);
      }
      expect(sink.posts).toHaveLength(1);
    }
  );

  it('retries a duplicate delivery as existing and still posts the same events to Axiom', async () => {
    const stream = uniqueStream('duplicate');
    const batch = auditBatch(1, 3, stream);
    const body = await encoded(batch);
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const counters = emptyCounters();
    const target = instrumentR2(env, counters);

    const first = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target);
    const second = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target);

    expect(first.result.explicitAcks).toHaveLength(1);
    expect(second.result.explicitAcks).toHaveLength(1);
    expect(counters).toMatchObject({ attempts: 2, conditional: 2, written: 1, existing: 1 });
    expect(await listObjectKeys(`streams/${stream}/batches/`)).toEqual([
      await directBatchKey(stream, batch),
    ]);
    expect(sink.posts).toHaveLength(2);
    const ids = batch.events.map(event => event.id);
    for (const post of sink.posts) expect(post.ids).toEqual(ids);
  });

  it('quarantines invalid and foreign bodies without a sink, page or stream object', async () => {
    const foreign = uniqueStream('foreign');
    const forged = auditBatch(1, 2, `uts:production:3`);
    forged.events = forged.events.map(event => ({
      ...event,
      source: 'kilo:uts:production' as const,
    }));
    const foreignBody = await encodeAuditBatch(forged);
    const invalidBody = new TextEncoder().encode('not a gzip frame');
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const counters = emptyCounters();

    const { batch, result } = await runDelivery(
      'kilo-audit',
      [
        { body: invalidBody.buffer, attempts: 1 },
        { body: foreignBody.buffer, attempts: 1 },
      ],
      instrumentR2(env, counters)
    );

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(2);
    expect(sink.posts).toEqual([]);
    expect(counters.attempts).toBe(2);
    expect(await listObjectKeys(`streams/${foreign}/batches/`)).toEqual([]);
    for (const [index, raw] of [invalidBody, foreignBody].entries()) {
      const message = batch.messages[index];
      expect(await stash(deadLetterKey(null, message.timestamp, message.id))).toEqual(
        new Uint8Array(raw)
      );
    }
  });

  it('retries incomplete Axiom receipts until the last DLQ attempt, then preserves the R2 copy', async () => {
    const stream = uniqueStream('partial');
    const batch = auditBatch(1, 3, stream);
    const body = await encoded(batch);
    const counters = emptyCounters();
    const target = instrumentR2(env, counters);

    const partial = axiomSink(post => receipt(post.ids.length - 1, 1));
    vi.stubGlobal('fetch', partial.impl);
    const primaryOrder: string[] = [];
    const primary = await runDelivery('kilo-audit', [{ body, attempts: 1 }], target, primaryOrder);
    expect(primary.result.explicitAcks).toEqual([]);
    expect(primary.result.retryMessages).toHaveLength(1);
    expect(primaryOrder).toEqual([
      `retry:${primary.batch.messages[0].id}:${archiveRetryDelaySeconds(1)}`,
    ]);
    expect(partial.posts).toHaveLength(1);

    const bad = axiomSink(() => Response.json({ ok: true }));
    vi.stubGlobal('fetch', bad.impl);
    const dlqOrder: string[] = [];
    const dlq = await runDelivery('kilo-audit-dlq', [{ body, attempts: 1 }], target, dlqOrder);
    expect(dlq.result.explicitAcks).toEqual([]);
    expect(dlq.result.retryMessages).toHaveLength(1);
    expect(dlqOrder).toEqual([`retry:${dlq.batch.messages[0].id}:900`]);
    expect(bad.posts).toHaveLength(1);

    // The last DLQ delivery can ack only because this exact archive key is confirmed in R2.
    vi.stubGlobal('fetch', partial.impl);
    const finalOrder: string[] = [];
    const final = await runDelivery(
      'kilo-audit-dlq',
      [{ body, attempts: 101 }],
      target,
      finalOrder
    );
    expect(final.result.explicitAcks).toEqual([final.batch.messages[0].id]);
    expect(final.result.retryMessages).toEqual([]);
    expect(finalOrder).toEqual([`ack:${final.batch.messages[0].id}`]);
    expect(await readDirect(await directBatchKey(stream, batch))).toEqual(batch);
    expect(await listObjectKeys(`dead-letter/${stream}/`)).toEqual([]);
    expect(counters).toMatchObject({ attempts: 3, written: 1, existing: 2 });
  });

  it('logs the dead-letter-only archive and its range before acking the final DLQ attempt', async () => {
    const stream = uniqueStream('dead-letter-only');
    const audit = auditBatch(4, 6, stream);
    const body = await encoded(audit);
    const canonicalKey = await directBatchKey(stream, audit);
    const sink = axiomSink(() => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', sink.impl);
    const order: string[] = [];
    const log = vi.spyOn(console, 'error').mockImplementation(line => {
      if (String(line).includes('"event":"audit_relay.dead_letter_archived"')) {
        order.push('dead-letter-archived');
      }
    });
    const target: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          if (args[0] === canonicalKey) throw new Error('canonical R2 write failed');
          return env.AUDIT_ARCHIVE.put(...args);
        },
      },
    };

    const { batch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body, attempts: 101 }],
      target,
      order
    );
    const message = batch.messages[0];
    expect(result.explicitAcks).toEqual([message.id]);
    expect(result.retryMessages).toEqual([]);
    expect(await env.AUDIT_ARCHIVE.get(canonicalKey)).toBeNull();
    expect(await stash(deadLetterKey(stream, message.timestamp, message.id))).toEqual(
      await canonicalGzip(audit)
    );
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'audit_relay.dead_letter_archived',
        queue: 'kilo-audit-dlq',
        stream,
        fromSeq: 4,
        toSeq: 6,
      })
    );
    expect(order).toEqual(['dead-letter-archived', `ack:${message.id}`]);
  });

  it('a terminal put failure on the final DLQ attempt is held in backup even when Axiom fails; retries stay retryable', async () => {
    const stream = uniqueStream('terminal-drop');
    const body = await encoded(auditBatch(1, 1, stream));
    const logs = captureLogs();
    const sink = axiomSink(() => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', sink.impl);
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 down');
        },
      },
    };
    const retryable = await runDelivery('kilo-audit-dlq', [{ body, attempts: 1 }], failing);
    expect(retryable.result.explicitAcks).toEqual([]);
    expect(retryable.result.retryMessages).toHaveLength(1);
    expect(logs.events()).toContain('audit_relay.batch_delivery_failed');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_lost');

    const terminal = await runDelivery('kilo-audit-dlq', [{ body, attempts: 101 }], failing);
    expect(terminal.result.explicitAcks).toEqual([terminal.batch.messages[0].id]);
    expect(terminal.result.retryMessages).toEqual([]);
    expect(sink.posts).toHaveLength(2);
    // The R2 failure takes precedence over the Axiom failure, so the final attempt preserves
    // the exact bytes in the stream's durable backup instead of acking as an owed Axiom copy.
    expect(logs.events()).not.toContain('audit_relay.dead_letter_axiom_owed');
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_dropped');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_lost');
    const held = await runInDurableObject(
      getStreamDOStub(env, stream),
      async (_instance, state) => [
        ...(await state.storage.list<Uint8Array>({ prefix: 'dead_letter_backup:' })).values(),
      ]
    );
    expect(held).toHaveLength(1);
  });

  it('quarantines a redelivery whose content conflicts with the acked receipt for its range', async () => {
    const stream = uniqueStream('ack-conflict');
    const first = auditBatch(1, 2, stream);
    const second = auditBatch(1, 2, stream);
    expect(canonicalJson(second)).not.toBe(canonicalJson(first));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();

    const firstBody = await encoded(first);
    const firstRun = await runDelivery('kilo-audit', [{ body: firstBody, attempts: 1 }]);
    expect(firstRun.result.explicitAcks).toHaveLength(1);

    const secondBody = await encoded(second);
    const secondRun = await runDelivery('kilo-audit', [{ body: secondBody, attempts: 1 }]);
    // Non-retryable: quarantined as ack_conflict evidence and acked, never retried or folded.
    expect(secondRun.result.explicitAcks).toEqual([secondRun.batch.messages[0].id]);
    expect(secondRun.result.retryMessages).toEqual([]);
    expect(logs.events()).toContain('audit_relay.dead_letter_given_up');
    expect(logs.lines.some(line => line.includes('"reason":"ack_conflict"'))).toBe(true);
    const message = secondRun.batch.messages[0];
    expect(await stash(deadLetterKey(null, message.timestamp, message.id))).toEqual(
      new Uint8Array(secondBody)
    );

    const registry = getRegistryDOStub(env);
    const state = await runInDurableObject(registry, async (_instance, doState) => ({
      ack: await doState.storage.get<{ through: number }>(`axiom_acked:${stream}`),
      receipt: await doState.storage.get<{ digest: string; key: string }>(
        `axiom_receipt:${stream}:1:2`
      ),
    }));
    expect(state.ack).toMatchObject({ through: 2 });
    expect(state.receipt).toEqual({
      digest: await sha256Hex(canonicalJson(first)),
      key: await directBatchKey(stream, first),
      ackedAt: expect.any(Number),
    });
  });

  it('final DLQ ack_conflict with the quarantine write down holds the conflicting bytes in StreamDO backup', async () => {
    const stream = uniqueStream('ack-conflict-final-backup');
    const first = auditBatch(1, 2, stream);
    const second = auditBatch(1, 2, stream);
    expect(canonicalJson(second)).not.toBe(canonicalJson(first));
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();

    const firstRun = await runDelivery('kilo-audit', [{ body: await encoded(first), attempts: 1 }]);
    expect(firstRun.result.explicitAcks).toHaveLength(1);

    // R2 refuses only the dead-letter writes: the direct write and Axiom still land, so the
    // delivery reaches the ack-conflict quarantine, whose write then fails on the final attempt.
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          if (typeof args[0] === 'string' && args[0].startsWith('dead-letter/')) {
            throw new Error('r2 down');
          }
          return env.AUDIT_ARCHIVE.put(...args);
        },
      },
    };
    const secondBody = await encoded(second);
    const secondRun = await runDelivery(
      'kilo-audit-dlq',
      [{ body: secondBody, attempts: 101 }],
      failing
    );
    // Settled by preservation, never retried past the DLQ limit and never dropped silently.
    expect(secondRun.result.explicitAcks).toEqual([secondRun.batch.messages[0].id]);
    expect(secondRun.result.retryMessages).toEqual([]);
    expect(logs.events()).toContain('audit_relay.dead_letter_write_failed');
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_lost');

    const heldBytes = await runInDurableObject(
      getStreamDOStub(env, stream),
      async (_instance, state) => {
        const rows = [
          ...(
            await state.storage.list<{ bytes: Uint8Array }>({
              prefix: 'dead_letter_backup:',
            })
          ).values(),
        ];
        return rows.map(row => row.bytes);
      }
    );
    expect(heldBytes).toEqual([await canonicalGzip(second)]);
  });

  it('a refused final DLQ body whose quarantine write fails is held in backup, and logged lost when that fails too', async () => {
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 down');
        },
      },
    };
    const raw = new TextEncoder().encode(`not a gzip frame ${crypto.randomUUID()}`);

    const early = await runDelivery(
      'kilo-audit-dlq',
      [{ body: raw.buffer, attempts: 100 }],
      failing
    );
    expect(early.result.retryMessages).toHaveLength(1);
    expect(early.result.explicitAcks).toEqual([]);

    const final = await runDelivery(
      'kilo-audit-dlq',
      [{ body: raw.buffer, attempts: 101 }],
      failing
    );
    const message = final.batch.messages[0];
    expect(final.result.explicitAcks).toEqual([message.id]);
    expect(final.result.retryMessages).toEqual([]);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_lost');
    const heldBytes = await runInDurableObject(
      getStreamDOStub(env, UNKNOWN_STREAM_OBJECT),
      async (_instance, state) =>
        [
          ...(
            await state.storage.list<{ key: string; bytes: Uint8Array }>({
              prefix: 'dead_letter_backup:',
            })
          ).values(),
        ]
          .filter(row => row.key === deadLetterKey(null, message.timestamp, message.id))
          .map(row => row.bytes)
    );
    expect(heldBytes).toEqual([raw]);

    const noBackup: Env = {
      ...failing,
      AUDIT_STREAM: {
        ...env.AUDIT_STREAM,
        getByName: () => {
          throw new Error('do down');
        },
        get: () => {
          throw new Error('do down');
        },
      } as unknown as Env['AUDIT_STREAM'],
    };
    const lost = await runDelivery(
      'kilo-audit-dlq',
      [{ body: raw.buffer, attempts: 101 }],
      noBackup
    );
    expect(lost.result.explicitAcks).toEqual([lost.batch.messages[0].id]);
    expect(lost.result.retryMessages).toEqual([]);
    expect(logs.events()).toContain('audit_relay.batch_delivery_lost');
  });

  it('final DLQ preservation writes canonical gzip to the R2 dead-letter key, never the wire canary', async () => {
    const stream = uniqueStream('final-canonical-r2');
    const batch = auditBatch(1, 2, stream);
    const wire = wireWithDiscardedCanary(batch);
    const expected = await canonicalGzip(batch);
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          if (typeof args[0] === 'string' && args[0].startsWith('streams/')) {
            throw new Error('r2 down');
          }
          return env.AUDIT_ARCHIVE.put(...args);
        },
      },
    };

    const { batch: messageBatch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body: new Uint8Array(wire).buffer, attempts: 101 }],
      failing
    );
    expect(result.explicitAcks).toEqual([messageBatch.messages[0].id]);
    expect(result.retryMessages).toEqual([]);
    const message = messageBatch.messages[0];
    const stored = await env.AUDIT_ARCHIVE.get(
      deadLetterKey(stream, message.timestamp, message.id)
    );
    expect(stored).not.toBeNull();
    const storedBytes = new Uint8Array(await stored!.arrayBuffer());
    expect(storedBytes).toEqual(expected);
    expect(Buffer.from(storedBytes).includes(SYNTHETIC_CANARY)).toBe(false);
    const storedText = await new Response(
      new Blob([storedBytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(storedText).toBe(canonicalJson(batch));
    expect(JSON.stringify(sink.posts)).not.toContain(SYNTHETIC_CANARY);
    expect(logs.lines.join('\n')).not.toContain(SYNTHETIC_CANARY);
  });

  it('final DLQ attempt with R2 down holds canonical bytes in StreamDO backup and the alarm flushes them', async () => {
    const stream = uniqueStream('final-backup');
    const batchPayload = auditBatch(1, 1, stream);
    const wire = wireWithDiscardedCanary(batchPayload);
    const expected = await canonicalGzip(batchPayload);
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 down');
        },
      },
    };

    const { batch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body: new Uint8Array(wire).buffer, attempts: 101 }],
      failing
    );
    expect(result.explicitAcks).toEqual([batch.messages[0].id]);
    expect(result.retryMessages).toEqual([]);
    expect(sink.posts).toHaveLength(1);
    expect(logs.events()).not.toContain('audit_relay.dead_letter_axiom_owed');
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.batch_delivery_lost');

    const message = batch.messages[0];
    const key = deadLetterKey(stream, message.timestamp, message.id);
    expect(await env.AUDIT_ARCHIVE.get(key)).toBeNull();
    const stub = getStreamDOStub(env, stream);
    const heldBytes = await runInDurableObject(stub, async (_instance, state) => {
      const rows = [
        ...(
          await state.storage.list<{ bytes: Uint8Array }>({ prefix: 'dead_letter_backup:' })
        ).values(),
      ];
      return rows.map(row => row.bytes);
    });
    expect(heldBytes).toEqual([expected]);
    expect(Buffer.from(heldBytes[0]).includes(SYNTHETIC_CANARY)).toBe(false);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const stored = await env.AUDIT_ARCHIVE.get(key);
    expect(stored).not.toBeNull();
    const storedBytes = new Uint8Array(await stored!.arrayBuffer());
    expect(storedBytes).toEqual(expected);
    expect(Buffer.from(storedBytes).includes(SYNTHETIC_CANARY)).toBe(false);
    expect(JSON.stringify(sink.posts)).not.toContain(SYNTHETIC_CANARY);
    expect(logs.lines.join('\n')).not.toContain(SYNTHETIC_CANARY);
    const remaining = await runInDurableObject(stub, async (_instance, state) => [
      ...(await state.storage.list({ prefix: 'dead_letter_backup:' })).keys(),
    ]);
    expect(remaining).toEqual([]);
  });

  it('final DLQ attempt with a full backup acks as batch_delivery_lost, never silently', async () => {
    const stream = uniqueStream('final-backup-full');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('dead_letter_backup_counters', {
        rows: 256,
        bytes: 0,
        conflicts: 0,
        unpaged: 0,
      });
    });
    const body = await encoded(auditBatch(1, 1, stream));
    const logs = captureLogs();
    const sink = axiomSink(() => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', sink.impl);
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 down');
        },
      },
    };
    const { batch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body, attempts: 101 }],
      failing
    );
    expect(result.explicitAcks).toEqual([batch.messages[0].id]);
    expect(result.retryMessages).toEqual([]);
    expect(sink.posts).toHaveLength(1);
    expect(logs.events()).toContain('audit_relay.batch_delivery_lost');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_axiom_owed');
    const rows = await runInDurableObject(stub, async (_instance, state) => [
      ...(await state.storage.list({ prefix: 'dead_letter_backup:' })).keys(),
    ]);
    expect(rows).toEqual([]);
  });

  it('final DLQ attempt whose canonical gzip fails acks as batch_delivery_lost, never silently', async () => {
    const stream = uniqueStream('final-encode-fail');
    const body = await encoded(auditBatch(1, 1, stream));
    const logs = captureLogs();
    const sink = axiomSink(() => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', sink.impl);
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 down');
        },
      },
    };
    vi.stubGlobal(
      'CompressionStream',
      class {
        constructor() {
          throw new Error('gzip down');
        }
      }
    );
    const { batch, result } = await runDelivery(
      'kilo-audit-dlq',
      [{ body, attempts: 101 }],
      failing
    );
    expect(result.explicitAcks).toEqual([batch.messages[0].id]);
    expect(result.retryMessages).toEqual([]);
    expect(logs.events()).toContain('audit_relay.batch_delivery_lost');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_held');
  });

  it('load: 864 shuffled deliveries across 8 streams, duplicates and DLQ redeliveries', async () => {
    const started = performance.now();
    const streams = Array.from({ length: 8 }, (_, index) => uniqueStream(`load-${index}`));
    const unique = streams.flatMap(stream =>
      Array.from({ length: 100 }, (_, index) => auditBatch(index * 2 + 1, index * 2 + 2, stream))
    );
    const encodedUnique = await Promise.all(
      unique.map(async batch => ({ batch, body: await encoded(batch) }))
    );
    const messages = encodedUnique.map(({ body }) => ({ body, attempts: 1 }));
    // Four duplicates per stream on the primary queue and four on the DLQ.
    const duplicates = streams.flatMap((stream, streamIndex) =>
      encodedUnique
        .filter(({ batch }) => batch.stream === stream)
        .slice(streamIndex % 2, (streamIndex % 2) + 4)
        .map(({ body }) => ({ body, attempts: 1 }))
    );
    // Deterministic interleave instead of a random shuffle, so a rerun sees the same order.
    const deliveries = [...messages, ...duplicates];
    const ordered = deliveries
      .map((message, index) => ({ message, key: (index * 97) % deliveries.length }))
      .sort((left, right) => left.key - right.key)
      .map(entry => entry.message);
    const chunks = Array.from({ length: Math.ceil(ordered.length / 10) }, (_, index) =>
      ordered.slice(index * 10, (index + 1) * 10)
    );

    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const counters = emptyCounters();
    const target = instrumentR2(env, counters);
    let acks = 0;
    for (const chunk of chunks) {
      const { result } = await runDelivery('kilo-audit', chunk, target);
      expect(result.retryMessages).toEqual([]);
      acks += result.explicitAcks.length;
    }
    const { result: dlqResult } = await runDelivery(
      'kilo-audit-dlq',
      duplicates.map(message => ({ ...message, attempts: 1 })),
      target
    );
    expect(dlqResult.retryMessages).toEqual([]);
    acks += dlqResult.explicitAcks.length;

    const elapsedMs = performance.now() - started;
    const delivered = ordered.length + duplicates.length;
    console.log(
      JSON.stringify({
        event: 'audit_relay.direct_load',
        deliveries: delivered,
        invocations: chunks.length + 1,
        uniqueBatches: unique.length,
        elapsedMs: Math.round(elapsedMs),
        deliveriesPerSecond: Math.round((delivered / elapsedMs) * 1000),
        r2: counters,
        axiomPosts: sink.posts.length,
      })
    );

    expect(acks).toBe(delivered);
    expect(delivered).toBeGreaterThanOrEqual(800);
    expect(counters.conditional).toBe(counters.attempts);
    expect(counters.attempts).toBe(delivered);
    expect(counters.written).toBe(unique.length);
    expect(counters.existing).toBe(delivered - unique.length);
    expect(counters.mostOpen).toBeLessThanOrEqual(MESSAGE_CONCURRENCY);
    expect(counters.mostOpen).toBeGreaterThan(1);
    expect(sink.posts).toHaveLength(delivered);
    expect(sink.posts.every(post => post.url.startsWith(AXIOM_PREFIX))).toBe(true);
    for (const stream of streams) {
      expect(await listObjectKeys(`streams/${stream}/batches/`)).toHaveLength(100);
    }
    for (const stream of streams) {
      const sample = encodedUnique.find(entry => entry.batch.stream === stream);
      if (sample === undefined) throw new Error(`no load batch for ${stream}`);
      const key = await directBatchKey(stream, sample.batch);
      expect(await readDirect(key)).toEqual(sample.batch);
    }
  }, 120_000);

  it('accepts valid internal-read-proxy batches on its dedicated queue and quarantines refused ones with metadata only', async () => {
    const stream = 'internal-read-proxy:development:query:0';
    const validBatch: AuditBatch = {
      schemaVersion: 1,
      stream,
      fromSeq: 1,
      toSeq: 1,
      events: [
        {
          specversion: '1.0',
          id: '11111111-1111-4111-8111-111111111111',
          source: 'kilo:internal-read-proxy:development',
          type: 'ai.kilo.internal_read_proxy.query.executed',
          time: '2026-12-10T00:00:00.000Z',
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 2,
            outcome: 'success',
            actor: { kind: 'user', id: 'user-1' },
            attributes: {
              service: 'db',
              tokenId: '22222222-2222-4222-8222-222222222222',
              sqlSha256: 'a'.repeat(64),
              sqlLength: 10,
              sqlPreview: 'SELECT 1',
              durationMs: 5,
              rowCount: 1,
              truncated: false,
              bytesOut: 64,
            },
          },
        },
      ],
    };
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const counters = emptyCounters();
    const target = instrumentR2(env, counters);
    const { result } = await runDelivery(
      'kilo-audit-internal-read-proxy-local',
      [{ body: await encodeAuditBatch(validBatch), attempts: 1 }],
      target
    );
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toEqual([]);
    expect(sink.posts).toHaveLength(1);

    // A batch carrying a forbidden raw `token` attribute must be quarantined with metadata only.
    const forbiddenBatch: AuditBatch = {
      ...validBatch,
      fromSeq: 2,
      toSeq: 2,
      events: [
        {
          ...validBatch.events[0],
          id: '33333333-3333-4333-8333-333333333333',
          data: {
            ...validBatch.events[0].data,
            attributes: { service: 'db', token: 'kilo_irp_db_secret_never_persist' },
          },
        },
      ],
    };
    const bad = await runDelivery(
      'kilo-audit-internal-read-proxy-local',
      [{ body: await encodeAuditBatch(forbiddenBatch), attempts: 1, id: 'bad-irp-1' }],
      target
    );
    expect(bad.result.explicitAcks).toHaveLength(1);
    const quarantined = await listObjectKeys('dead-letter/unknown/');
    expect(quarantined.length).toBeGreaterThan(0);
    const badKeys = quarantined.filter(key => key.includes('bad-irp-1'));
    expect(badKeys).toHaveLength(1);
    const badText = await (await env.AUDIT_ARCHIVE.get(badKeys[0]))?.text();
    expect(badText).not.toContain('kilo_irp_db_secret_never_persist');
    expect(badText).toContain('refused_invalid_internal_read_proxy_event');

    // Sending the production queue into the local deployment is refused with metadata only.
    const wrongEnv = await runDelivery(
      'kilo-audit-internal-read-proxy',
      [{ body: await encodeAuditBatch(validBatch), attempts: 1, id: 'wrong-env-irp-1' }],
      target
    );
    expect(wrongEnv.result.explicitAcks).toHaveLength(1);
    const wrongEnvKeys = (await listObjectKeys('dead-letter/unknown/')).filter(key =>
      key.includes('wrong-env-irp-1')
    );
    expect(wrongEnvKeys).toHaveLength(1);
    expect(await (await env.AUDIT_ARCHIVE.get(wrongEnvKeys[0]))?.text()).toContain(
      'refused_environment_mismatch'
    );

    // Internal-read-proxy event types sent on the STS queue must be refused (no validation bypass).
    const smuggledOnSts: AuditBatch = {
      ...validBatch,
      stream: 'sts:development:bundle:web',
      events: [
        {
          ...validBatch.events[0],
          id: '44444444-4444-4444-8444-444444444444',
          source: 'kilo:sts:development',
          data: {
            ...validBatch.events[0].data,
            attributes: { service: 'db', token: 'kilo_irp_db_smuggled_on_sts' },
          },
        },
      ],
    };
    const smuggled = await runDelivery(
      'kilo-audit-local',
      [{ body: await encodeAuditBatch(smuggledOnSts), attempts: 1, id: 'smuggled-irp-1' }],
      target
    );
    expect(smuggled.result.explicitAcks).toHaveLength(1);
    const smuggledKeys = (await listObjectKeys('dead-letter/unknown/')).filter(key =>
      key.includes('smuggled-irp-1')
    );
    expect(smuggledKeys).toHaveLength(1);
    const smuggledText = await (await env.AUDIT_ARCHIVE.get(smuggledKeys[0]))?.text();
    expect(smuggledText).not.toContain('kilo_irp_db_smuggled_on_sts');
    expect(smuggledText).toContain('refused_source_mismatch');
  });

  it('accepts internal-read-proxy ledger streams and audit events for every known service, and quarantines upstream credentials', async () => {
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const target = instrumentR2(env, emptyCounters());
    const services = [
      'db',
      'axiom',
      'sentry',
      'r2',
      'analytics-engine',
      'pylon',
      'posthog',
      'perf-profile',
    ] as const;
    for (const [index, service] of services.entries()) {
      const ledgerBatch: AuditBatch = {
        schemaVersion: 1,
        stream: `internal-read-proxy:development:ledger:${service}`,
        fromSeq: 1,
        toSeq: 1,
        events: [
          {
            specversion: '1.0',
            id: `5555555${index}-5555-4555-8555-555555555555`,
            source: 'kilo:internal-read-proxy:development',
            type: 'ai.kilo.internal_read_proxy.token.issued',
            time: '2026-12-10T00:00:00.000Z',
            datacontenttype: 'application/json',
            data: {
              classUid: 3001,
              activityId: 1,
              outcome: 'success',
              actor: { kind: 'user', id: 'user-1' },
              attributes: {
                service,
                tokenId: '22222222-2222-4222-8222-222222222222',
                ttlDays: 7,
                permissionGeneration: 1,
                expiresAt: '2026-12-17T00:00:00.000Z',
                ...(service === 'r2' ? { allowedBuckets: ['kilocode-sessions'] } : {}),
              },
            },
          },
        ],
      };
      const { result } = await runDelivery(
        'kilo-audit-internal-read-proxy-local',
        [{ body: await encodeAuditBatch(ledgerBatch), attempts: 1 }],
        target
      );
      expect(result.explicitAcks).toHaveLength(1);
      expect(result.retryMessages).toEqual([]);
    }

    const axiomQuery: AuditBatch = {
      schemaVersion: 1,
      stream: 'internal-read-proxy:development:query:1',
      fromSeq: 1,
      toSeq: 1,
      events: [
        {
          specversion: '1.0',
          id: '66666666-6666-4666-8666-666666666666',
          source: 'kilo:internal-read-proxy:development',
          type: 'ai.kilo.internal_read_proxy.query.executed',
          time: '2026-12-10T00:00:00.000Z',
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 2,
            outcome: 'success',
            actor: { kind: 'user', id: 'user-1' },
            attributes: {
              service: 'axiom',
              tokenId: '22222222-2222-4222-8222-222222222222',
              operation: 'apl',
              requestSha256: 'b'.repeat(64),
              requestLength: 40,
              requestPreview: "['kilo-gateway'] | take ?",
              target: 'kilo-gateway',
              resultStatus: 'ok',
              durationMs: 30,
              rowCount: 1,
              truncated: false,
              bytesOut: 128,
            },
          },
        },
      ],
    };
    const accepted = await runDelivery(
      'kilo-audit-internal-read-proxy-local',
      [{ body: await encodeAuditBatch(axiomQuery), attempts: 1 }],
      target
    );
    expect(accepted.result.explicitAcks).toHaveLength(1);
    expect(sink.posts).toHaveLength(services.length + 1);

    const leaked: AuditBatch = {
      ...axiomQuery,
      fromSeq: 2,
      toSeq: 2,
      events: [
        {
          ...axiomQuery.events[0],
          id: '77777777-7777-4777-8777-777777777777',
          data: {
            ...axiomQuery.events[0].data,
            attributes: {
              ...axiomQuery.events[0].data.attributes,
              requestPreview: "['logs'] | where auth == 'xaat-leaked-axiom-token'",
            },
          },
        },
      ],
    };
    const crossService: AuditBatch = {
      ...axiomQuery,
      fromSeq: 3,
      toSeq: 3,
      events: [
        {
          ...axiomQuery.events[0],
          id: '88888888-8888-4888-8888-888888888888',
          data: {
            ...axiomQuery.events[0].data,
            attributes: { ...axiomQuery.events[0].data.attributes, operation: 'query' },
          },
        },
      ],
    };
    for (const [batch, id] of [
      [leaked, 'leaked-irp-axiom-1'],
      [crossService, 'cross-service-irp-1'],
    ] as const) {
      const refused = await runDelivery(
        'kilo-audit-internal-read-proxy-local',
        [{ body: await encodeAuditBatch(batch), attempts: 1, id }],
        target
      );
      expect(refused.result.explicitAcks).toHaveLength(1);
      const keys = (await listObjectKeys('dead-letter/unknown/')).filter(key => key.includes(id));
      expect(keys).toHaveLength(1);
      const text = await (await env.AUDIT_ARCHIVE.get(keys[0]))?.text();
      expect(text).not.toContain('xaat-leaked-axiom-token');
      expect(text).toContain('refused_invalid_internal_read_proxy_event');
    }
    expect(sink.posts).toHaveLength(services.length + 1);
  });

  it('archives the canonical batch, never wire bytes a duplicate JSON key smuggled in', async () => {
    const batch: AuditBatch = {
      schemaVersion: 1,
      stream: 'internal-read-proxy:development:query:0',
      fromSeq: 41,
      toSeq: 41,
      events: [
        {
          specversion: '1.0',
          id: crypto.randomUUID(),
          source: 'kilo:internal-read-proxy:development',
          type: 'ai.kilo.internal_read_proxy.query.executed',
          time: '2026-12-10T00:00:00.000Z',
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 2,
            outcome: 'success',
            actor: { kind: 'user', id: 'user-1' },
            attributes: {
              service: 'db',
              tokenId: '22222222-2222-4222-8222-222222222222',
              sqlSha256: 'a'.repeat(64),
              sqlLength: 10,
              sqlPreview: 'SELECT 1',
              durationMs: 5,
              rowCount: 1,
              truncated: false,
              bytesOut: 64,
            },
          },
        },
      ],
    };
    // JSON.parse keeps the last of two equal keys, so the batch validates as `SELECT 1` while the
    // wire bytes still carry the first value.
    const wire = JSON.stringify(batch).replace(
      '"sqlPreview":"SELECT 1"',
      '"sqlPreview":"kilo_irp_db_duplicate_key_secret","sqlPreview":"SELECT 1"'
    );
    const body = await new Response(
      new Blob([wire]).stream().pipeThrough(new CompressionStream('gzip'))
    ).arrayBuffer();
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);

    const { result } = await runDelivery('kilo-audit-internal-read-proxy-local', [
      { body, attempts: 1 },
    ]);
    expect(result.explicitAcks).toHaveLength(1);
    const object = await env.AUDIT_ARCHIVE.get(await directBatchKey(batch.stream, batch));
    if (!object) throw new Error('archived batch missing');
    const stored = await new Response(
      object.body.pipeThrough(new DecompressionStream('gzip'))
    ).text();
    expect(stored).toBe(canonicalJson(batch));
    expect(stored).not.toContain('kilo_irp_db_duplicate_key_secret');
  });

  it('retains only refusal metadata for internal-read-proxy ack conflicts and final DLQ preservation', async () => {
    const queue = 'kilo-audit-internal-read-proxy-local';
    const stream = 'internal-read-proxy:development:query:0';
    const makeBatch = (seq: number, id: string): AuditBatch => ({
      schemaVersion: 1,
      stream,
      fromSeq: seq,
      toSeq: seq,
      events: [
        {
          specversion: '1.0',
          id,
          source: 'kilo:internal-read-proxy:development',
          type: 'ai.kilo.internal_read_proxy.query.executed',
          time: '2026-12-10T00:00:00.000Z',
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 2,
            outcome: 'success',
            actor: { kind: 'user', id: 'user-1' },
            attributes: {
              service: 'db',
              tokenId: crypto.randomUUID(),
              sqlSha256: 'a'.repeat(64),
              sqlLength: 10,
              sqlPreview: 'SELECT 1',
              durationMs: 5,
              rowCount: 1,
              truncated: false,
              bytesOut: 64,
            },
          },
        },
      ],
    });
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const logs = captureLogs();

    const first = makeBatch(5001, crypto.randomUUID());
    const firstRun = await runDelivery(queue, [{ body: await encoded(first), attempts: 1 }]);
    expect(firstRun.result.explicitAcks).toHaveLength(1);

    const conflict = makeBatch(5001, crypto.randomUUID());
    const conflictWire = wireWithDiscardedCanary(conflict);
    const conflictRun = await runDelivery(queue, [
      { body: new Uint8Array(conflictWire).buffer, attempts: 1, id: 'sensitive-irp-conflict' },
    ]);
    expect(conflictRun.result.explicitAcks).toEqual([conflictRun.batch.messages[0].id]);
    const conflictKeys = (await listObjectKeys('dead-letter/unknown/')).filter(key =>
      key.includes('sensitive-irp-conflict')
    );
    expect(conflictKeys).toHaveLength(1);
    const conflictObject = await env.AUDIT_ARCHIVE.get(conflictKeys[0]);
    const conflictText = await conflictObject?.text();
    expect(conflictText).toBe(JSON.stringify({ queue, reason: 'ack_conflict' }));
    expect(conflictText).not.toContain(SYNTHETIC_CANARY);

    const final = makeBatch(5002, crypto.randomUUID());
    const finalWire = wireWithDiscardedCanary(final);
    const failing: Env = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async (...args: Parameters<R2Bucket['put']>) => {
          if (typeof args[0] === 'string' && args[0].startsWith('streams/')) {
            throw new Error('r2 down');
          }
          return env.AUDIT_ARCHIVE.put(...args);
        },
      },
    };
    const finalRun = await runDelivery(
      `${queue}-dlq`,
      [{ body: new Uint8Array(finalWire).buffer, attempts: 101, id: 'sensitive-irp-final' }],
      failing
    );
    expect(finalRun.result.explicitAcks).toEqual([finalRun.batch.messages[0].id]);
    const finalKeys = (await listObjectKeys(`dead-letter/${stream}/`)).filter(key =>
      key.includes('sensitive-irp-final')
    );
    expect(finalKeys).toHaveLength(1);
    const finalObject = await env.AUDIT_ARCHIVE.get(finalKeys[0]);
    const finalText = await finalObject?.text();
    expect(finalText).toBe(JSON.stringify({ queue: `${queue}-dlq`, reason: 'final_dlq_attempt' }));
    expect(finalText).not.toContain(SYNTHETIC_CANARY);

    expect(JSON.stringify(sink.posts)).not.toContain(SYNTHETIC_CANARY);
    expect(logs.lines.join('\n')).not.toContain(SYNTHETIC_CANARY);
  });

  it('quarantines another producer event type on the UTS queue', async () => {
    const logs = captureLogs();
    const sink = axiomSink(post => receipt(post.ids.length));
    vi.stubGlobal('fetch', sink.impl);
    const forged = auditBatch(1, 1, 'uts:production:3');
    forged.events = forged.events.map(event => ({
      ...event,
      source: 'kilo:uts:production' as const,
      type: 'ai.kilo.sts.token.denied',
    }));

    const { result } = await runDelivery('kilo-audit-uts', [
      { body: await encoded(forged), attempts: 1 },
    ]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(sink.posts).toEqual([]);
    expect(logs.lines.some(line => line.includes('refused_source_mismatch'))).toBe(true);
  });
});
