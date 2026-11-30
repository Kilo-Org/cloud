import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';
import {
  SLACK_CLIENT_ID,
  SLACK_CLIENT_SECRET,
  SLACK_ENCRYPTION_KEY,
  SLACK_SIGNING_SECRET,
} from '@kilocode/web-shared/lib/config.server';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { createProviderLogger } from '@/lib/bot/platforms/shared';
import { createSlackApiLogger } from '@/lib/integrations/platforms/slack/api-logger';

let cached:
  | {
      clientSecret: string;
      signingSecret: string;
      encryptionKey: string;
      adapter: SlackAdapter;
    }
  | undefined;

export async function getSlackAdapter() {
  const [clientSecret, signingSecret, encryptionKey] = await Promise.all([
    readServerSecret('SLACK_CLIENT_SECRET', SLACK_CLIENT_SECRET),
    readServerSecret('SLACK_SIGNING_SECRET', SLACK_SIGNING_SECRET),
    readServerSecret('SLACK_ENCRYPTION_KEY', SLACK_ENCRYPTION_KEY),
  ]).catch(() => {
    throw new Error('Slack adapter credentials unavailable');
  });
  // Undefined lets the Slack SDK fall back to its own env lookup. Only env mode may do that.
  if (
    (!clientSecret && serverSecretFromSts('SLACK_CLIENT_SECRET')) ||
    (!encryptionKey && serverSecretFromSts('SLACK_ENCRYPTION_KEY'))
  ) {
    throw new Error('Slack adapter credentials unavailable');
  }
  if (
    cached?.clientSecret === clientSecret &&
    cached.signingSecret === signingSecret &&
    cached.encryptionKey === encryptionKey
  ) {
    return cached.adapter;
  }
  const adapter = createSlackAdapter({
    clientId: SLACK_CLIENT_ID,
    clientSecret,
    signingSecret,
    encryptionKey: encryptionKey || undefined,
    logger: createProviderLogger('Slack'),
    webClientOptions: { logger: createSlackApiLogger() },
  });
  cached = { clientSecret, signingSecret, encryptionKey, adapter };
  return adapter;
}
