import { createGitHubAdapter } from '@chat-adapter/github';
import { getGitHubAppCredentials } from '@/lib/integrations/platforms/github/app-selector';

let cached:
  | {
      appId: string;
      privateKey: string;
      webhookSecret: string;
      adapter: ReturnType<typeof createGitHubAdapter>;
    }
  | undefined;

export async function getGitHubAdapter() {
  const { appId, privateKey, webhookSecret } = await getGitHubAppCredentials('standard');
  if (
    cached?.appId === appId &&
    cached.privateKey === privateKey &&
    cached.webhookSecret === webhookSecret
  ) {
    return cached.adapter;
  }
  const adapter = createGitHubAdapter({
    appId,
    privateKey,
    webhookSecret,
    botUserId: process.env.NODE_ENV === 'development' ? 242397087 : 240665456,
    userName: process.env.NODE_ENV === 'development' ? 'kilocode-dev' : 'kilocode-bot',
  });
  cached = { appId, privateKey, webhookSecret, adapter };
  return adapter;
}
