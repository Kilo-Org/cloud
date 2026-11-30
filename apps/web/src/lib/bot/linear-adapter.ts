import { createLinearAdapter, type LinearAdapter } from '@chat-adapter/linear';
import {
  LINEAR_CLIENT_ID,
  LINEAR_CLIENT_SECRET,
  LINEAR_WEBHOOK_SECRET,
} from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createProviderLogger } from '@/lib/bot/platforms/shared';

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
export async function getLinearAdapter() {
  const [clientSecret, webhookSecret] = await Promise.all([
    readServerSecret('LINEAR_CLIENT_SECRET', LINEAR_CLIENT_SECRET),
    readServerSecret('LINEAR_WEBHOOK_SECRET', LINEAR_WEBHOOK_SECRET),
  ]).catch(() => {
    throw new Error('Linear adapter credentials unavailable');
  });
  if (cached?.clientSecret === clientSecret && cached.webhookSecret === webhookSecret) {
    return cached.adapter;
  }
  const adapter = createLinearAdapter({
    clientId: LINEAR_CLIENT_ID,
    clientSecret,
    webhookSecret,
    logger: createProviderLogger('Linear'),
    mode: 'agent-sessions',
    userName: process.env.NODE_ENV === 'production' ? 'kilo' : 'kilo-dev',
  });
  cached = { clientSecret, webhookSecret, adapter };
  return adapter;
}
