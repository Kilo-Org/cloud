import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';
import { SLACK_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import {
  memoizeLatest,
  readOptionalServerSecret,
  readServerSecret,
} from '@kilocode/web-shared/lib/server-secret';

// Every secret is passed as a string, never `undefined`: the adapter falls back to
// `process.env.SLACK_*` only for a nullish option, and an empty string disables that fallback.
const slackAdapterFor = memoizeLatest(
  (clientSecret: string, signingSecret: string, encryptionKey: string) =>
    createSlackAdapter({
      clientId: SLACK_CLIENT_ID,
      clientSecret,
      signingSecret,
      encryptionKey,
    })
);

/** The process's Slack adapter for the secrets this request read; rebuilt only when one changes. */
export async function getSlackAdapter(): Promise<SlackAdapter> {
  const [clientSecret, signingSecret, encryptionKey] = await Promise.all([
    readServerSecret('SLACK_CLIENT_SECRET'),
    readServerSecret('SLACK_SIGNING_SECRET'),
    // Optional, as before: an unset key (or one STS reports missing) is '', which stores
    // installations unencrypted. A failed read still rejects rather than dropping encryption.
    readOptionalServerSecret('SLACK_ENCRYPTION_KEY'),
  ]);
  return slackAdapterFor(clientSecret, signingSecret, encryptionKey);
}
