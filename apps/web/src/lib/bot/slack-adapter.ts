import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';
import { getSlackInstallationByTeamId } from '@/lib/integrations/slack-service';
import { SLACK_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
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
    readServerSecret('SLACK_CLIENT_SECRET'),
    readServerSecret('SLACK_SIGNING_SECRET'),
    readServerSecret('SLACK_ENCRYPTION_KEY'),
  ]).catch(() => {
    throw new Error('Slack adapter credentials unavailable');
  });
  if (
    cached &&
    cached.clientSecret === clientSecret &&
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
  // Postgres is the single source of truth for workspace installations, so
  // webhook handling never depends on a Redis copy that can drift or be evicted.
  adapter.getInstallation = installationId => getSlackInstallationByTeamId(installationId);
  cached = { clientSecret, signingSecret, encryptionKey, adapter };
  return adapter;
}
