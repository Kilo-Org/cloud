import { createGitHubAdapter, type GitHubAdapter } from '@chat-adapter/github';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

let cached:
  | {
      appId: string;
      privateKey: string;
      webhookSecret: string;
      adapter: GitHubAdapter;
    }
  | undefined;

export async function getGitHubAdapter() {
  const [privateKey, webhookSecret] = await Promise.all([
    readServerSecret('GITHUB_APP_PRIVATE_KEY'),
    readServerSecret('GITHUB_APP_WEBHOOK_SECRET'),
  ]).catch(error => {
    throw new Error('GitHub adapter credentials unavailable', { cause: error });
  });
  const appId = process.env.GITHUB_APP_ID || '';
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
    botUserId: process.env.NODE_ENV === 'development' ? 367816113 : 240665456,
    userName: process.env.NODE_ENV === 'development' ? 'kilocode-dev' : 'kilocode-bot',
  });
  cached = { appId, privateKey, webhookSecret, adapter };
  return adapter;
}
