import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import { CALLBACK_DELIVERY_MAX_ATTEMPTS } from './delivery.js';
import type * as DeliveryModule from './delivery.js';
import { createCallbackQueueConsumer } from './queue-consumer.js';
import type { CallbackJob, CallbackQueueJob } from './types.js';

const { deliverCallbackJobMock, logErrorMock, withFieldsMock, withTagsMock } = vi.hoisted(() => {
  const logErrorMock = vi.fn();
  const logWarnMock = vi.fn();
  const withTagsMock = vi.fn(() => ({ error: logErrorMock, warn: logWarnMock }));
  const withFieldsMock = vi.fn(() => ({
    error: logErrorMock,
    warn: logWarnMock,
    withTags: withTagsMock,
  }));
  return {
    deliverCallbackJobMock: vi.fn(),
    logErrorMock,
    withFieldsMock,
    withTagsMock,
  };
});

vi.mock('./delivery.js', async importOriginal => ({
  ...(await importOriginal<typeof DeliveryModule>()),
  deliverCallbackJob: deliverCallbackJobMock,
}));

vi.mock('../logger.js', () => ({
  logger: { withFields: withFieldsMock },
}));

const job: CallbackJob = {
  target: {
    url: 'https://example.com/callback',
    headers: { 'X-Legacy-Secret': 'stored-header-value' },
  },
  payload: {
    sessionId: 'session-1',
    cloudAgentSessionId: 'session-1',
    messageId: 'message-1',
    status: 'completed',
    lastAssistantMessageText: 'assistant-output-value',
  },
};

async function consume(attempts: number) {
  const message = {
    body: job,
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const consumer = createCallbackQueueConsumer({} as Env, {} as ServiceTokensExecutionContext);
  await consumer({
    messages: [message],
  } as unknown as MessageBatch<CallbackQueueJob>);
  return message;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('callback queue consumer', () => {
  it('acknowledges a delivered callback', async () => {
    deliverCallbackJobMock.mockResolvedValue({ type: 'success' });

    const message = await consume(1);

    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('schedules a retryable failure with the existing backoff', async () => {
    deliverCallbackJobMock.mockResolvedValue({ type: 'retry', delaySeconds: 60 });

    const message = await consume(1);

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
  });

  it('retries an exhausted retryable delivery so the queue dead-letters it', async () => {
    deliverCallbackJobMock.mockResolvedValue({
      type: 'failed',
      error: 'Callback delivery failed after 5 attempts: HTTP 503',
      retryable: true,
    });

    const message = await consume(CALLBACK_DELIVERY_MAX_ATTEMPTS);

    expect(deliverCallbackJobMock).toHaveBeenCalledWith(
      job.target,
      job.payload,
      CALLBACK_DELIVERY_MAX_ATTEMPTS,
      expect.anything()
    );
    expect(message.retry).toHaveBeenCalledWith();
    expect(message.ack).not.toHaveBeenCalled();
    expect(withFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudAgentSessionId: 'session-1',
        messageId: 'message-1',
        attempts: CALLBACK_DELIVERY_MAX_ATTEMPTS,
      })
    );
    expect(withTagsMock).toHaveBeenCalledWith({ logTag: 'callback_delivery_dead_lettered' });
    expect(logErrorMock).toHaveBeenCalledTimes(1);

    const logged = JSON.stringify([...withFieldsMock.mock.calls, ...withTagsMock.mock.calls]);
    expect(logged).not.toContain('stored-header-value');
    expect(logged).not.toContain('assistant-output-value');
  });

  it('acknowledges a nonretryable failure without dead-lettering it', async () => {
    deliverCallbackJobMock.mockResolvedValue({
      type: 'failed',
      error: 'Callback delivery failed after 1 attempts: HTTP 400',
      retryable: false,
    });

    const message = await consume(1);

    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    expect(withTagsMock).not.toHaveBeenCalled();
  });
});
