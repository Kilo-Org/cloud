import { LinearAdapter, type LinearAdapterConfig } from '@chat-adapter/linear';
import type { WebhookOptions } from 'chat';
import type {
  EntityWebhookPayloadWithCommentData,
  EntityWebhookPayloadWithReactionData,
} from '@linear/sdk/webhooks';
import { LINEAR_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createProviderLogger } from '@/lib/bot/platforms/shared';

class KiloLinearAdapter extends LinearAdapter {
  protected override async onCommentEvent(
    payload: EntityWebhookPayloadWithCommentData,
    options?: WebhookOptions
  ): Promise<void> {
    if (this.mode !== 'comments') return;
    await super.onCommentEvent(payload, options);
  }

  protected override async onReactionEvent(
    _payload: EntityWebhookPayloadWithReactionData
  ): Promise<void> {
    // Reactions are debug-only in the SDK; skipping avoids an installation read/refresh.
  }
}

let cached:
  | {
      clientSecret: string;
      webhookSecret: string;
      adapter: LinearAdapter;
    }
  | undefined;

/**
 * Linear chat adapter configured for multi-tenant OAuth installs.
 *
 * Runs in `agent-sessions` mode, which means @-mentions on a Linear issue
 * create an agent session and subsequent replies in that session are routed
 * through the same `bot.onNewMention` pipeline as Slack/GitHub.
 *
 * `userName` is the bot's display name used for mention detection — in
 * production this is "kilo" (matches the Linear app's configured actor),
 * and in non-prod we use "kilo-dev" so local/dev installations don't
 * collide with the production app when the same Linear workspace is
 * connected to both.
 */
export class LinearAdapterCredentialsUnavailableError extends Error {
  constructor() {
    super('Linear adapter credentials unavailable');
    this.name = 'LinearAdapterCredentialsUnavailableError';
  }
}

export async function getLinearAdapter() {
  const [clientSecret, webhookSecret] = await Promise.all([
    readServerSecret('LINEAR_CLIENT_SECRET'),
    readServerSecret('LINEAR_WEBHOOK_SECRET'),
  ]).catch(() => {
    throw new LinearAdapterCredentialsUnavailableError();
  });
  if (cached && cached.clientSecret === clientSecret && cached.webhookSecret === webhookSecret) {
    return cached.adapter;
  }
  const config: LinearAdapterConfig = {
    clientId: LINEAR_CLIENT_ID,
    clientSecret,
    webhookSecret,
    logger: createProviderLogger('Linear'),
    mode: 'agent-sessions',
    userName: process.env.NODE_ENV === 'production' ? 'kilo' : 'kilo-dev',
  };
  const adapter = new KiloLinearAdapter(config);
  cached = { clientSecret, webhookSecret, adapter };
  return adapter;
}
