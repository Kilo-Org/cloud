import { createLinearAdapter, type LinearAdapter } from '@chat-adapter/linear';
import { LINEAR_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { memoizeLatest, readServerSecret } from '@kilocode/web-shared/lib/server-secret';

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
 *
 * The secrets are passed as strings, never `undefined`: the adapter reads
 * `process.env.LINEAR_*` only for a nullish option.
 */
const linearAdapterFor = memoizeLatest((clientSecret: string, webhookSecret: string) =>
  createLinearAdapter({
    clientId: LINEAR_CLIENT_ID,
    clientSecret,
    webhookSecret,
    mode: 'agent-sessions',
    userName: process.env.NODE_ENV === 'production' ? 'kilo' : 'kilo-dev',
  })
);

/** The process's Linear adapter for the secrets this request read; rebuilt only when one changes. */
export async function getLinearAdapter(): Promise<LinearAdapter> {
  const [clientSecret, webhookSecret] = await Promise.all([
    readServerSecret('LINEAR_CLIENT_SECRET'),
    readServerSecret('LINEAR_WEBHOOK_SECRET'),
  ]);
  return linearAdapterFor(clientSecret, webhookSecret);
}
