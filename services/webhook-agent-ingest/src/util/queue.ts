import { logger } from './logger';

export type WebhookDeliveryMessage = {
  namespace: string;
  triggerId: string;
  requestId: string;
};

/** Cloudflare Queues accepts at most 100 messages in a single `sendBatch` call. */
export const QUEUE_SEND_BATCH_LIMIT = 100;

export async function enqueueWebhookDelivery(
  queue: Queue<WebhookDeliveryMessage>,
  message: WebhookDeliveryMessage
): Promise<void> {
  await queue.send(message, { contentType: 'json' });

  logger.info('Webhook delivery message enqueued', {
    namespace: message.namespace,
    triggerId: message.triggerId,
    requestId: message.requestId,
  });
}

export async function enqueueWebhookDeliveries(
  queue: Queue<WebhookDeliveryMessage>,
  messages: readonly WebhookDeliveryMessage[]
): Promise<void> {
  const [first] = messages;
  if (first === undefined) return;
  if (messages.length === 1) {
    await enqueueWebhookDelivery(queue, first);
    return;
  }
  for (let offset = 0; offset < messages.length; offset += QUEUE_SEND_BATCH_LIMIT) {
    const batch = messages.slice(offset, offset + QUEUE_SEND_BATCH_LIMIT);
    await queue.sendBatch(batch.map(message => ({ body: message, contentType: 'json' as const })));
  }

  logger.info('Webhook delivery messages enqueued', {
    count: messages.length,
    namespace: first.namespace,
    triggerId: first.triggerId,
  });
}
