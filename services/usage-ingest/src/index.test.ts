import { describe, expect, it, vi } from 'vitest';
import { usage, wireUsage } from './usage.test-fixture';
import worker from './index';
import { MAX_USAGE_BYTES, type Env } from './publish-usage';

type SendResult = Awaited<ReturnType<Env['USAGE_INGEST_QUEUE']['send']>>;
const queueResult: SendResult = {
  metadata: { metrics: { backlogCount: 1, backlogBytes: 1 } },
};

function setup() {
  const send = vi.fn<Env['USAGE_INGEST_QUEUE']['send']>().mockResolvedValue(queueResult);
  const env: Env = {
    STS_ENVIRONMENT: 'development',
    USAGE_INGEST_PUBLISH_SECRET: 'synthetic-local-secret',
    USAGE_INGEST_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() },
    USAGE_INGEST_DLQ: { send: vi.fn(), sendBatch: vi.fn(), metrics: vi.fn() },
    USAGE_INGEST_ENKRYPT_QUEUE: { send: vi.fn(), sendBatch: vi.fn(), metrics: vi.fn() },
    USAGE_INGEST_ENKRYPT_DLQ: { send: vi.fn(), sendBatch: vi.fn(), metrics: vi.fn() },
  };
  return { send, env };
}

function request(body: BodyInit = JSON.stringify(usage), headers: HeadersInit = {}) {
  return new Request('https://example.test/usage', {
    method: 'POST',
    body,
    headers: { Authorization: 'Bearer synthetic-local-secret', ...headers },
    duplex: 'half',
  } as RequestInit);
}

function chunked(text: string) {
  const bytes = new TextEncoder().encode(text);
  // Split the emoji's UTF-8 bytes across stream chunks.
  const split = bytes.indexOf(0xf0) + 1;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    },
  });
}

describe('usage publisher', () => {
  it('forwards the exact validated event and waits for queue acceptance', async () => {
    const { send, env } = setup();
    const accepted = Promise.withResolvers<SendResult>();
    send.mockReturnValue(accepted.promise);
    let responded = false;
    const response = worker.fetch(request(chunked(JSON.stringify(usage))), env).then(value => {
      responded = true;
      return value;
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(wireUsage, { contentType: 'json' }));
    expect(responded).toBe(false);
    accepted.resolve(queueResult);
    expect((await response).status).toBe(202);
  });

  it('enqueues the retired usage keys as placeholders, replacing any legacy values', async () => {
    const { send, env } = setup();
    const body = JSON.stringify({
      ...usage,
      core: { ...usage.core, cache_discount: -2500, abuse_classification: 200 },
      metadata: {
        ...usage.metadata,
        http_x_vercel_ip_latitude: 52.37,
        http_x_vercel_ip_longitude: 4.89,
        has_middle_out_transform: true,
        upstream_id: 'chatcmpl-legacy',
        moderation_latency: 12.5,
        system_prompt_length: 2048,
        max_tokens: 4096,
        message_id: 'gen-legacy',
      },
    });
    expect((await worker.fetch(request(body), env)).status).toBe(202);
    expect(send.mock.calls[0][0]).toMatchObject({
      core: { cache_discount: null, abuse_classification: 0 },
      metadata: {
        message_id: '<missing>',
        http_x_vercel_ip_latitude: null,
        http_x_vercel_ip_longitude: null,
        has_middle_out_transform: null,
        upstream_id: null,
        moderation_latency: null,
        system_prompt_length: null,
        max_tokens: null,
      },
    });
  });

  it('strips unknown keys before enqueueing the validated event', async () => {
    const { send, env } = setup();
    const body = JSON.stringify({
      ...usage,
      extra: 'discard',
      core: { ...usage.core, extra: 'discard' },
      metadata: { ...usage.metadata, extra: 'discard' },
    });
    expect((await worker.fetch(request(body), env)).status).toBe(202);
    expect(send).toHaveBeenCalledExactlyOnceWith(wireUsage, { contentType: 'json' });
  });

  it.each([null, 'Bearer wrong'])('rejects auth %s before accessing the body', async auth => {
    const { send, env } = setup();
    const req = request();
    if (auth === null) req.headers.delete('Authorization');
    else req.headers.set('Authorization', auth);
    const body = vi.spyOn(req, 'body', 'get');
    expect((await worker.fetch(req, env)).status).toBe(401);
    expect(body).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('fails closed with configured secret %s', async secret => {
    const { send, env } = setup();
    env.USAGE_INGEST_PUBLISH_SECRET = secret;
    const req = request();
    const body = vi.spyOn(req, 'body', 'get');
    expect((await worker.fetch(req, env)).status).toBe(503);
    expect(body).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['{', JSON.stringify({ ...usage, core: { ...usage.core, cost: 1.5 } })])(
    'rejects malformed JSON or invalid usage',
    async body => {
      const { send, env } = setup();
      expect((await worker.fetch(request(body), env)).status).toBe(400);
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('rejects invalid UTF-8 and unreadable streams without enqueueing', async () => {
    const { send, env } = setup();
    const invalidUtf8 = new TextEncoder().encode(JSON.stringify(usage));
    invalidUtf8[invalidUtf8.indexOf(0xf0)] = 0xff;
    const unreadable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('synthetic read failure'));
      },
    });
    expect((await worker.fetch(request(invalidUtf8), env)).status).toBe(400);
    expect((await worker.fetch(request(unreadable), env)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it.each<HeadersInit>([{}, { 'Content-Length': '1' }])(
    'limits actual multibyte streamed bytes',
    async headers => {
      const { send, env } = setup();
      const oversized = JSON.stringify({ ...usage, posthog_distinct_id: '🙂'.repeat(30_000) });
      expect(oversized.length).toBeLessThan(MAX_USAGE_BYTES);
      expect((await worker.fetch(request(chunked(oversized), headers), env)).status).toBe(413);
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('returns 413 before oversized-body cancellation cleanup finishes', async () => {
    const { send, env } = setup();
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_USAGE_BYTES + 1));
      },
      cancel,
    });
    let status: number | undefined;
    const response = worker.fetch(request(stream), env).then(value => {
      status = value.status;
    });
    try {
      await vi.waitFor(() => expect(status).toBe(413));
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
      expect(send).not.toHaveBeenCalled();
    } finally {
      cleanup.resolve();
      await response;
    }
  });

  it('accepts the serialized boundary but rejects JSON expansion beyond it', async () => {
    const { send, env } = setup();
    const event = { ...usage, posthog_distinct_id: '' };
    event.posthog_distinct_id = 'x'.repeat(
      MAX_USAGE_BYTES - Buffer.byteLength(JSON.stringify(event))
    );
    expect((await worker.fetch(request(JSON.stringify(event)), env)).status).toBe(202);
    send.mockClear();
    // Compact exponent notation grows when the validated event is reserialized.
    // `metadata.latency` stays a plain number, so this body passes validation and
    // the size check is what rejects it.
    const compact = JSON.stringify({
      ...event,
      posthog_distinct_id: event.posthog_distinct_id.slice(3),
      metadata: { ...event.metadata, latency: 1e20 },
    }).replace('100000000000000000000', '1e20');
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(MAX_USAGE_BYTES);
    expect((await worker.fetch(request(compact), env)).status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  describe.each([
    { label: '1-byte', unit: 'a', width: 1 },
    { label: '2-byte', unit: 'é', width: 2 },
    { label: '3-byte', unit: '€', width: 3 },
    { label: '4-byte', unit: '🙂', width: 4 },
  ])('enforces MAX_USAGE_BYTES with $label UTF-8 padding', ({ unit, width }) => {
    function sizedEvent(targetBytes: number, latency?: number) {
      const base = {
        ...usage,
        posthog_distinct_id: '',
        ...(latency === undefined ? {} : { metadata: { ...usage.metadata, latency } }),
      };
      const extra = targetBytes - Buffer.byteLength(JSON.stringify(base));
      const padding = unit.repeat(Math.floor(extra / width)) + 'a'.repeat(extra % width);
      const event = { ...base, posthog_distinct_id: padding };
      expect(Buffer.byteLength(JSON.stringify(event))).toBe(targetBytes);
      return event;
    }

    it('accepts a serialized payload of exactly MAX_USAGE_BYTES bytes', async () => {
      const { send, env } = setup();
      const body = JSON.stringify(sizedEvent(MAX_USAGE_BYTES));
      expect(Buffer.byteLength(body)).toBe(MAX_USAGE_BYTES);
      expect((await worker.fetch(request(body), env)).status).toBe(202);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('rejects a reserialized payload of MAX_USAGE_BYTES + 1 bytes', async () => {
      const { send, env } = setup();
      const serialized = JSON.stringify(sizedEvent(MAX_USAGE_BYTES + 1, 1e20));
      expect(Buffer.byteLength(serialized)).toBe(MAX_USAGE_BYTES + 1);
      const body = serialized.replace('100000000000000000000', '1e20');
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_USAGE_BYTES);
      expect((await worker.fetch(request(body), env)).status).toBe(413);
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('accepts a legacy record at the boundary that the retired key padding grows', async () => {
    const { send, env } = setup();
    const legacy = {
      ...usage,
      core: { ...usage.core, cache_discount: 0, abuse_classification: 0 },
      posthog_distinct_id: '',
    };
    legacy.posthog_distinct_id = 'x'.repeat(
      MAX_USAGE_BYTES - Buffer.byteLength(JSON.stringify(legacy))
    );
    const body = JSON.stringify(legacy);
    expect(Buffer.byteLength(body)).toBe(MAX_USAGE_BYTES);
    expect((await worker.fetch(request(body), env)).status).toBe(202);
    const queued = JSON.stringify(send.mock.calls[0][0]);
    expect(Buffer.byteLength(queued)).toBeGreaterThan(MAX_USAGE_BYTES);
  });

  it('returns a safe failure when enqueue rejects', async () => {
    const { send, env } = setup();
    send.mockRejectedValue(new Error('sensitive queue details'));
    const response = await worker.fetch(request(), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Queue unavailable' });
  });

  it('rejects deeply nested Bouncer data without enqueueing', async () => {
    const { send, env } = setup();
    // Build JSON text directly so serialization in the test cannot overflow first.
    const depth = 10_000;
    const body = JSON.stringify({
      ...usage,
      bouncer_usage_event: { request_id: 'synthetic', payload: { nested: 0 } },
    }).replace('"nested":0', `"nested":${'['.repeat(depth)}0${']'.repeat(depth)}`);
    expect(Buffer.byteLength(body)).toBeLessThan(MAX_USAGE_BYTES);
    const response = await worker.fetch(request(body), env);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Usage payload too large' });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps unrelated paths and unsupported methods out of the queue', async () => {
    const { send, env } = setup();
    expect((await worker.fetch(new Request('https://example.test/elsewhere'), env)).status).toBe(
      404
    );
    const response = await worker.fetch(new Request('https://example.test/usage'), env);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
    expect(send).not.toHaveBeenCalled();
  });
});
