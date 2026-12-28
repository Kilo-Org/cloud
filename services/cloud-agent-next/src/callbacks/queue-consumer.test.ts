import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import { signQueueMessage } from '../do-capability.js';
import { CALLBACK_PROVENANCE_QUEUE, CallbackJobSchema, type CallbackJob } from './types.js';
import { CALLBACK_BATCH_CONCURRENCY, createCallbackQueueConsumer } from './queue-consumer.js';
import type { DeliveryResult } from './delivery.js';
import { logger } from '../logger.js';

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'rojo=00f067aa0ba902b7';

const { deliverCallbackJob } = vi.hoisted(() => ({ deliverCallbackJob: vi.fn() }));
vi.mock('./delivery.js', () => ({ deliverCallbackJob }));

const env = {} as Env;
const ctx = {} as Parameters<typeof createCallbackQueueConsumer>[1];

type TestMessage = {
  body: unknown;
  attempts: number;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
};

function makeJob(messageId: string): CallbackJob {
  return {
    target: { url: `https://callback.test/${messageId}` },
    payload: {
      sessionId: `session-${messageId}`,
      cloudAgentSessionId: `cloud-${messageId}`,
      messageId,
      status: 'completed',
    },
  };
}

function makeMessage(messageId: string): TestMessage {
  return {
    body: makeJob(messageId),
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function makeBatch(messages: TestMessage[]): MessageBatch<unknown> {
  return { messages } as unknown as MessageBatch<unknown>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  deliverCallbackJob.mockReset();
});

describe('createCallbackQueueConsumer', () => {
  it('resolves immediately for an empty batch', async () => {
    const consumer = createCallbackQueueConsumer(env, ctx);
    await expect(consumer(makeBatch([]))).resolves.toBeUndefined();
    expect(deliverCallbackJob).not.toHaveBeenCalled();
  });

  it.each([
    ['no object', 'job'],
    ['an empty body', {}],
    ['a target that is no URL', { ...makeJob('m'), target: { url: 'nowhere' } }],
    ['an unknown status', { ...makeJob('m'), payload: { ...makeJob('m').payload, status: 'x' } }],
    ['an interaction without a question', { type: 'interaction', target: { url: 'workspace:x' } }],
    ['a callback job that claims a type', { ...makeJob('m'), type: 'interaction' }],
  ])('dead-letters a malformed message with %s', async (_name, body) => {
    const malformed = { ...makeMessage('malformed'), body };
    const sibling = makeMessage('sibling');
    deliverCallbackJob.mockResolvedValue({ type: 'success' } satisfies DeliveryResult);

    await createCallbackQueueConsumer(env, ctx)(makeBatch([malformed, sibling]));

    expect(malformed.retry).toHaveBeenCalledTimes(1);
    expect(malformed.ack).not.toHaveBeenCalled();
    expect(sibling.ack).toHaveBeenCalledTimes(1);
    expect(deliverCallbackJob).toHaveBeenCalledTimes(1);
  });

  it('delivers signed and unsigned jobs, and dead-letters a job changed after signing', async () => {
    const keyed = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) } as Env;
    const job = makeJob('signed');
    const provenance = signQueueMessage(keyed, CALLBACK_PROVENANCE_QUEUE, job);
    expect(provenance).toBeDefined();
    const signed = { ...makeMessage('signed'), body: { ...job, provenance } };
    const unsigned = makeMessage('unsigned');
    const forged = {
      ...makeMessage('forged'),
      body: { ...job, target: { url: 'https://attacker.test/' }, provenance },
    };
    deliverCallbackJob.mockResolvedValue({ type: 'success' } satisfies DeliveryResult);

    await createCallbackQueueConsumer(keyed, ctx)(makeBatch([signed, unsigned, forged]));

    expect(signed.ack).toHaveBeenCalledTimes(1);
    expect(unsigned.ack).toHaveBeenCalledTimes(1);
    expect(forged.ack).not.toHaveBeenCalled();
    expect(forged.retry).toHaveBeenCalledTimes(1);
    expect(deliverCallbackJob.mock.calls.map(([target]) => target.url).sort()).toEqual([
      'https://callback.test/signed',
      'https://callback.test/unsigned',
    ]);
  });

  it('processes fast messages while a slow sibling is still pending', async () => {
    const slow = makeMessage('slow');
    const fastA = makeMessage('fast-a');
    const fastB = makeMessage('fast-b');
    const slowGate = deferred<DeliveryResult>();

    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      if (target.url.endsWith('/slow')) return slowGate.promise;
      return Promise.resolve({ type: 'success' } satisfies DeliveryResult);
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    const pending = consumer(makeBatch([slow, fastA, fastB]));
    await flushMicrotasks();

    expect(fastA.ack).toHaveBeenCalledTimes(1);
    expect(fastB.ack).toHaveBeenCalledTimes(1);
    expect(slow.ack).not.toHaveBeenCalled();

    slowGate.resolve({ type: 'success' });
    await pending;
    expect(slow.ack).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrency and slides workers as messages finish', async () => {
    const batchSize = CALLBACK_BATCH_CONCURRENCY * 2;
    const messages = Array.from({ length: batchSize }, (_, i) => makeMessage(`m${i}`));
    const gates = new Map<string, ReturnType<typeof deferred<DeliveryResult>>>();
    let inFlight = 0;
    let maxInFlight = 0;
    const started: string[] = [];

    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      const id = target.url.slice(target.url.lastIndexOf('/') + 1);
      started.push(id);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred<DeliveryResult>();
      gates.set(id, gate);
      return gate.promise.finally(() => {
        inFlight--;
      });
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    const pending = consumer(makeBatch(messages));
    await flushMicrotasks();

    expect(maxInFlight).toBe(CALLBACK_BATCH_CONCURRENCY);
    expect(started).toEqual(Array.from({ length: CALLBACK_BATCH_CONCURRENCY }, (_, i) => `m${i}`));

    for (let i = 0; i < batchSize; i++) {
      const id = `m${i}`;
      const gate = gates.get(id);
      expect(gate).toBeDefined();
      if (!gate) continue;
      gate.resolve({ type: 'success' });
      await flushMicrotasks();
      if (i + CALLBACK_BATCH_CONCURRENCY < batchSize) {
        expect(started).toContain(`m${i + CALLBACK_BATCH_CONCURRENCY}`);
        expect(maxInFlight).toBeLessThanOrEqual(CALLBACK_BATCH_CONCURRENCY);
      }
    }

    await pending;
    expect(maxInFlight).toBeLessThanOrEqual(CALLBACK_BATCH_CONCURRENCY);
    for (const message of messages) {
      expect(message.ack).toHaveBeenCalledTimes(1);
    }
  });

  it('preserves per-message success, retry, and permanent-failure outcomes', async () => {
    const success = makeMessage('success');
    const retry = makeMessage('retry');
    const failed = makeMessage('failed');

    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      if (target.url.endsWith('/retry')) {
        return Promise.resolve({ type: 'retry', delaySeconds: 120 } satisfies DeliveryResult);
      }
      if (target.url.endsWith('/failed')) {
        return Promise.resolve({ type: 'failed', error: 'bad target' } satisfies DeliveryResult);
      }
      return Promise.resolve({ type: 'success' } satisfies DeliveryResult);
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    await consumer(makeBatch([success, retry, failed]));

    expect(success.ack).toHaveBeenCalledTimes(1);
    expect(success.retry).not.toHaveBeenCalled();
    expect(retry.ack).not.toHaveBeenCalled();
    expect(retry.retry).toHaveBeenCalledTimes(1);
    expect(retry.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
    expect(failed.ack).toHaveBeenCalledTimes(1);
    expect(failed.retry).not.toHaveBeenCalled();
  });

  it('retries exhausted deliveries for dead-lettering without acking or disturbing siblings', async () => {
    const exhausted = makeMessage('exhausted');
    const sibling = makeMessage('sibling');
    exhausted.attempts = 5;

    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      if (target.url.endsWith('/exhausted')) {
        return Promise.resolve({
          type: 'failed',
          error: 'Callback delivery failed after 5 attempts: HTTP 503',
          deadLetter: true,
        } satisfies DeliveryResult);
      }
      return Promise.resolve({ type: 'success' } satisfies DeliveryResult);
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    await expect(consumer(makeBatch([exhausted, sibling]))).resolves.toBeUndefined();

    expect(exhausted.ack).not.toHaveBeenCalled();
    expect(exhausted.retry).toHaveBeenCalledTimes(1);
    expect(sibling.ack).toHaveBeenCalledTimes(1);
    expect(sibling.retry).not.toHaveBeenCalled();
  });

  it('isolates unexpected errors so sibling messages still complete', async () => {
    const first = makeMessage('first');
    const throwing = makeMessage('throwing');
    const last = makeMessage('last');

    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      if (target.url.endsWith('/throwing')) {
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve({ type: 'success' } satisfies DeliveryResult);
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    await expect(consumer(makeBatch([first, throwing, last]))).rejects.toThrow('boom');

    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(last.ack).toHaveBeenCalledTimes(1);
    expect(throwing.ack).not.toHaveBeenCalled();
  });

  it('reports multiple unexpected errors in an AggregateError', async () => {
    const messages = ['a', 'b', 'c'].map(makeMessage);
    deliverCallbackJob.mockImplementation((target: { url: string }) => {
      if (target.url.endsWith('/a') || target.url.endsWith('/c')) {
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve({ type: 'success' } satisfies DeliveryResult);
    });

    const consumer = createCallbackQueueConsumer(env, ctx);
    await expect(consumer(makeBatch(messages))).rejects.toBeInstanceOf(AggregateError);
    expect(messages[1].ack).toHaveBeenCalledTimes(1);
  });

  it('forwards validated queued trace context and correlates retry logs with traceId', async () => {
    const message = makeMessage('traced');
    message.body = {
      ...(message.body as CallbackJob),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    deliverCallbackJob.mockResolvedValue({ type: 'retry', delaySeconds: 60 });
    const withFields = vi.spyOn(logger, 'withFields');

    await createCallbackQueueConsumer(env, ctx)(makeBatch([message]));

    expect(deliverCallbackJob).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://callback.test/traced' }),
      expect.objectContaining({ messageId: 'traced' }),
      1,
      expect.objectContaining({
        traceContext: {
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
          traceId: TRACE_ID,
        },
      })
    );
    const fields = withFields.mock.calls.map(([logged]) => logged);
    expect(fields).toContainEqual(
      expect.objectContaining({ traceId: TRACE_ID, delaySeconds: 60, attempts: 1 })
    );
    withFields.mockRestore();
  });

  it('drops malformed queued trace context without dead-lettering or adding traceId logs', async () => {
    const message = makeMessage('malformed-trace');
    message.body = {
      ...(message.body as CallbackJob),
      trace_context: { traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01` },
    };
    deliverCallbackJob.mockResolvedValue({ type: 'retry', delaySeconds: 60 });
    const withFields = vi.spyOn(logger, 'withFields');

    await createCallbackQueueConsumer(env, ctx)(makeBatch([message]));

    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(deliverCallbackJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      1,
      expect.objectContaining({ traceContext: undefined })
    );
    const fields = withFields.mock.calls.map(([logged]) => logged);
    expect(fields.some(logged => 'traceId' in logged)).toBe(false);
    withFields.mockRestore();
  });

  it('verifies provenance over the raw job including trace_context', async () => {
    const keyed = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) } as Env;
    const job = {
      ...makeJob('traced-signed'),
      trace_context: { traceparent: TRACEPARENT },
    };
    const provenance = signQueueMessage(keyed, CALLBACK_PROVENANCE_QUEUE, job);
    const accepted = { ...makeMessage('traced-signed'), body: { ...job, provenance } };
    const tampered = {
      ...makeMessage('traced-signed'),
      body: { ...job, trace_context: { traceparent: TRACEPARENT + 'tampered' }, provenance },
    };
    deliverCallbackJob.mockResolvedValue({ type: 'success' } satisfies DeliveryResult);

    await createCallbackQueueConsumer(keyed, ctx)(makeBatch([accepted, tampered]));

    expect(accepted.ack).toHaveBeenCalledTimes(1);
    expect(tampered.ack).not.toHaveBeenCalled();
    expect(tampered.retry).toHaveBeenCalledTimes(1);
    expect(deliverCallbackJob).toHaveBeenCalledTimes(1);
    expect(deliverCallbackJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      1,
      expect.objectContaining({
        traceContext: { traceparent: TRACEPARENT, traceId: TRACE_ID },
      })
    );
  });
});

describe('CallbackJobSchema trace_context', () => {
  const base = makeJob('schema');

  it('preserves valid trace_context fields', () => {
    const parsed = CallbackJobSchema.parse({
      ...base,
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    expect(parsed.trace_context).toEqual({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
  });

  it('drops malformed traceparent without rejecting the job', () => {
    const parsed = CallbackJobSchema.safeParse({
      ...base,
      trace_context: { traceparent: 'malformed', tracestate: TRACESTATE },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.trace_context).toBeUndefined();
  });

  it('drops malformed or oversized tracestate while preserving a valid traceparent', () => {
    for (const tracestate of ['bad\r\ntrace', 'x'.repeat(513)]) {
      const parsed = CallbackJobSchema.parse({
        ...base,
        trace_context: { traceparent: TRACEPARENT, tracestate },
      });
      expect(parsed.trace_context).toEqual({ traceparent: TRACEPARENT });
    }
  });

  it('omits trace_context for untraced jobs', () => {
    const parsed = CallbackJobSchema.parse(base);
    expect(parsed).not.toHaveProperty('trace_context');
  });
});
