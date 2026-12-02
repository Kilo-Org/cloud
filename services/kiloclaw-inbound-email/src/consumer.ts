import { STS_KILOCLAW_INBOUND_EMAIL_DELIVER } from '@kilocode/sts-contracts';
import { readStsToken, senderAuth } from '@kilocode/worker-utils/sts-sender';
import type { AppEnv, InboundEmailQueueMessage } from './types';
import { readKiloclawInboundEmailSecret } from './secrets';

const PERMANENT_DELIVERY_STATUSES = new Set([400, 404, 410, 422]);

export async function deliverInboundEmail(
  message: InboundEmailQueueMessage,
  env: AppEnv,
  ctx?: ExecutionContext
): Promise<void> {
  const mode = senderAuth(env.KILOCLAW_SENDER_AUTH);
  if (!mode) throw new Error('Invalid KiloClaw sender auth mode');
  const headers = new Headers({ 'content-type': 'application/json' });
  if (mode === 'sts') {
    const result = await readStsToken(env.STS, STS_KILOCLAW_INBOUND_EMAIL_DELIVER, ctx);
    if (result.kind !== 'token') throw new Error(`KiloClaw token unavailable: ${result.reason}`);
    headers.set('authorization', `Bearer ${result.token}`);
  } else {
    headers.set(
      'x-internal-api-key',
      await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET', ctx)
    );
    headers.set('x-kilo-caller', 'kiloclaw-inbound-email');
  }
  const response = await env.KILOCLAW.fetch(
    new Request('https://kiloclaw/api/platform/inbound-email', {
      method: 'POST',
      redirect: mode === 'sts' ? 'manual' : 'follow',
      headers,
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
