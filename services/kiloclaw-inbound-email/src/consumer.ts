import type { AppEnv, InboundEmailQueueMessage } from './types';
import { kiloclawPlatformCredential } from './platform-auth';

const PERMANENT_DELIVERY_STATUSES = new Set([400, 404, 410, 422]);

export async function deliverInboundEmail(
  message: InboundEmailQueueMessage,
  env: AppEnv,
  ctx?: ExecutionContext
): Promise<void> {
  const credential = await kiloclawPlatformCredential(env, ctx);
  const response = await env.KILOCLAW.fetch(
    new Request('https://kiloclaw/api/platform/inbound-email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [credential.header]: credential.value,
      },
      body: JSON.stringify(message),
    })
  );

  if (response.ok) return;

  if (PERMANENT_DELIVERY_STATUSES.has(response.status)) {
    console.warn(
      JSON.stringify({
        message: 'inbound email permanently rejected',
        instanceId: message.instanceId,
        messageId: message.messageId,
        from: message.from,
        to: message.to,
        status: response.status,
      })
    );
    return;
  }

  throw new Error(`Inbound email delivery failed with status ${response.status}`);
}

export async function handleQueue(
  batch: MessageBatch<InboundEmailQueueMessage>,
  env: AppEnv,
  ctx?: ExecutionContext
): Promise<void> {
  for (const message of batch.messages) {
    await deliverInboundEmail(message.body, env, ctx);
  }
}
