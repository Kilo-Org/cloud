import type { CallbackSenderAuthEnv } from '../../../cloud-agent-next/src/callbacks/callback-auth.js';
import { createCallbackQueueConsumer } from '../../../cloud-agent-next/src/callbacks/queue-consumer.js';
import type { CallbackQueueJob } from '../../../cloud-agent-next/src/callbacks/types.js';
import type { Env as AgentEnv } from '../../../cloud-agent-next/src/types.js';
import webhookWorker from '../../src/index';
import type { WebhookDeliveryMessage } from '../../src/util/queue';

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
