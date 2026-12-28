import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AXIOM_INGEST_TIMEOUT_MS,
  AXIOM_RECEIPT_MAX_BYTES,
  ingestAuditEvents,
} from '../src/relay/axiom';
import { timedFetch } from '../src/relay/timed-fetch';
import { auditBatch, axiomOk, recordingFetch } from './helpers';

const CONFIG = { url: 'https://api.axiom.co', dataset: 'kilo-audit-test', token: 'token' };

async function ingestAnswering(status: number) {
  const http = recordingFetch(() => new Response(null, { status }));
  return ingestAuditEvents(CONFIG, auditBatch(1, 1).events, http.impl);
}

describe('ingestAuditEvents', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears its timeout timer once a fast ingest answers', async () => {
    vi.useFakeTimers();
    const http = recordingFetch(axiomOk);
    expect(await ingestAuditEvents(CONFIG, auditBatch(1, 1).events, http.impl)).toEqual({
      kind: 'ok',
    });
    expect(http.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403, 408, 429, 500, 503])('treats HTTP %i as transient', async status => {
    expect(await ingestAnswering(status)).toEqual({
      kind: 'unavailable',
      detail: `http_${status}`,
    });
  });

  it.each([400, 413, 422])('reports HTTP %i as a payload rejection', async status => {
    expect(await ingestAnswering(status)).toEqual({ kind: 'payload_rejected', status });
  });

  it.each([404, 405, 409, 410])('reports HTTP %i as a refused destination', async status => {
    expect(await ingestAnswering(status)).toEqual({ kind: 'refused', status });
  });

  it('refuses redirects on every authenticated relay fetch, whatever the caller asked', async () => {
    const redirects: unknown[] = [];
    const http = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      redirects.push(init?.redirect);
      return new Response(null, { status: 503 });
    };
    await ingestAuditEvents(CONFIG, auditBatch(1, 1).events, http);
    await timedFetch(http, 'https://example.test/', { redirect: 'follow' }, 1_000, 'probe', () =>
      Promise.resolve(null)
    );
    expect(redirects).toEqual(['manual', 'manual']);
  });

  it('treats a network failure as transient', async () => {
    const result = await ingestAuditEvents(CONFIG, auditBatch(1, 1).events, async () => {
      throw new TypeError('network');
    });
    expect(result).toEqual({ kind: 'unavailable', detail: 'TypeError' });
  });

  it('releases an oversized receipt without waiting for stream cancellation', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(AXIOM_RECEIPT_MAX_BYTES + 1));
      },
      cancel,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        ingestAuditEvents(CONFIG, auditBatch(1, 1).events, async () => new Response(body)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('receipt read waited for cancellation')),
            1_000
          );
        }),
      ]);
      expect(result).toEqual({ kind: 'receipt', detail: 'too_large' });
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally {
      clearTimeout(timer);
      cleanup.resolve();
    }
  });

  it('never treats an incomplete or oversized 200 ingest receipt as success', async () => {
    const events = auditBatch(1, 2).events;
    const ingest = (body: string) =>
      ingestAuditEvents(CONFIG, events, async () => new Response(body));
    expect(await ingest('{}')).toEqual({ kind: 'receipt', detail: 'counts_missing' });
    expect(await ingest('{"ingested":1,"failed":1}')).toEqual({
      kind: 'partial',
      detail: 'failed_1',
    });
    expect(await ingest('{"ingested":1,"failed":0}')).toEqual({
      kind: 'partial',
      detail: 'ingested_1_of_2',
    });
    expect(await ingest(' '.repeat(AXIOM_RECEIPT_MAX_BYTES + 1))).toEqual({
      kind: 'receipt',
      detail: 'too_large',
    });
  });

  it('times out a hung receipt even after Axiom has sent its headers', async () => {
    vi.useFakeTimers();
    const received = Promise.withResolvers<void>();
    const attempt = ingestAuditEvents(CONFIG, auditBatch(1, 1).events, async (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          received.resolve();
        },
      });
      return new Response(body);
    });
    await received.promise;
    await vi.advanceTimersByTimeAsync(AXIOM_INGEST_TIMEOUT_MS);
    expect(await attempt).toEqual({ kind: 'unavailable', detail: 'TimeoutError' });
  });

  it(
    'gives up on an ingest that does not answer in time and reports it as transient',
    async () => {
      let signal: AbortSignal | null | undefined;
      const started = Date.now();
      const result = await ingestAuditEvents(CONFIG, auditBatch(1, 1).events, (_input, init) => {
        signal = init?.signal;
        const { promise, reject } = Promise.withResolvers<Response>();
        signal?.addEventListener('abort', () => reject(signal?.reason));
        return promise;
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(result).toEqual({ kind: 'unavailable', detail: 'TimeoutError' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(AXIOM_INGEST_TIMEOUT_MS);
    },
    AXIOM_INGEST_TIMEOUT_MS + 5_000
  );
});
