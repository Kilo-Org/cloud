import { DurableObject } from 'cloudflare:workers';
import type { CallbackSenderAuthEnv } from '../../../cloud-agent-next/src/callbacks/callback-auth.js';
import { createCallbackQueueConsumer } from '../../../cloud-agent-next/src/callbacks/queue-consumer.js';
import type { CallbackQueueJob } from '../../../cloud-agent-next/src/callbacks/types.js';
import type { Env as AgentEnv } from '../../../cloud-agent-next/src/types.js';
import webhookWorker from '../../src/index';
import type { WebhookDeliveryMessage } from '../../src/util/queue';

/**
 * Test-only object whose method fails with the retry flags a Durable Object error can carry. A
 * caller that still retried in its own code would run it more than once; the stored count makes
 * that visible after the error crosses the RPC boundary (test/integration/durable-object-retries).
 */
export class RetryProbeDO extends DurableObject {
  async recordFailure(kind: 'retryable' | 'overloaded' | 'plain'): Promise<never> {
    const attempts = ((await this.ctx.storage.get<number>('attempts')) ?? 0) + 1;
    await this.ctx.storage.put('attempts', attempts);
    const error = Object.assign(new Error(`probe ${kind} failure`), {
      ...(kind === 'plain' ? {} : { retryable: true }),
      ...(kind === 'overloaded' ? { overloaded: true } : {}),
    });
    throw error;
  }

  async attempts(): Promise<number> {
    return (await this.ctx.storage.get<number>('attempts')) ?? 0;
  }
}

export { SandboxSessionV2 } from '../../../cloud-agent-next/src/control-plane/session/session-do.js';
export { TriggerDO } from '../../src/index';

export const callbackQueueName = 'callback-settlement-test';

type Delivery = {
  id: string;
  attempt: number;
  job: CallbackQueueJob;
  disposition?: { type: 'ack' } | { type: 'retry'; delaySeconds: number | undefined };
};

let probe: { sender: CallbackSenderAuthEnv; deliveries: Delivery[] } | undefined;

export function observeCallbackQueue(sender: CallbackSenderAuthEnv): Delivery[] {
  const deliveries: Delivery[] = [];
  probe = { sender, deliveries };
  return deliveries;
}

export default {
  ...webhookWorker,
  async queue(
    batch: MessageBatch<CallbackQueueJob | WebhookDeliveryMessage>,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    if (batch.queue !== callbackQueueName) {
      await webhookWorker.queue(batch as MessageBatch<WebhookDeliveryMessage>, env);
      return;
    }
    if (!probe) throw new Error('Callback queue probe not installed');
    const { sender, deliveries } = probe;
    const messages = (batch as MessageBatch<CallbackQueueJob>).messages.map(message => {
      const delivery: Delivery = {
        id: message.id,
        attempt: message.attempts,
        job: structuredClone(message.body),
      };
      deliveries.push(delivery);
      return {
        id: message.id,
        timestamp: message.timestamp,
        attempts: message.attempts,
        body: message.body,
        ack: () => {
          message.ack();
          delivery.disposition = { type: 'ack' };
        },
        retry: (options?: QueueRetryOptions) => {
          // Compress time, not custody: Miniflare still schedules redelivery of this message.
          message.retry({ delaySeconds: 0 });
          delivery.disposition = { type: 'retry', delaySeconds: options?.delaySeconds };
        },
      };
    });
    await createCallbackQueueConsumer(
      { ...env, ...sender } as unknown as AgentEnv,
      ctx
    )({
      queue: batch.queue,
      messages,
      ackAll: () => batch.ackAll(),
      retryAll: options => batch.retryAll(options),
    });
  },
};
