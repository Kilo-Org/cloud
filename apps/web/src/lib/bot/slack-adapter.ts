import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';
import { SLACK_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createProviderLogger } from '@/lib/bot/platforms/shared';
import { createSlackApiLogger } from '@/lib/integrations/platforms/slack/api-logger';
import { getSlackInstallationByTeamId } from '@/lib/integrations/slack-service';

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
  adapter.getInstallation = teamId => getSlackInstallationByTeamId(teamId);
  adapter.setInstallation = async () => {
    throw new Error(
      'Slack installations are stored in Postgres; Redis installation writes are disabled'
    );
  };
  cached = { clientSecret, signingSecret, encryptionKey, adapter };
  return adapter;
}
