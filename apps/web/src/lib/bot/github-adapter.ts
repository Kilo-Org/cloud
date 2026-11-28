import { createGitHubAdapter, type GitHubAdapter } from '@chat-adapter/github';
import {
  getGitHubAppCredentials,
  readGitHubAppPrivateKey,
  readGitHubAppWebhookSecret,
} from '@/lib/integrations/platforms/github/app-selector';
import { memoizeLatest } from '@kilocode/web-shared/lib/server-secret';

// The secrets are passed as strings, never `undefined`: the adapter reads `process.env.GITHUB_*`
// only for a nullish option.
const githubAdapterFor = memoizeLatest((privateKey: string, webhookSecret: string) =>
  createGitHubAdapter({
    appId: getGitHubAppCredentials('standard').appId,
    privateKey,
    webhookSecret,
    botUserId: process.env.NODE_ENV === 'development' ? 242397087 : 240665456,
    userName: process.env.NODE_ENV === 'development' ? 'kilocode-dev' : 'kilocode-bot',
  })
);

/** The process's GitHub adapter for the secrets this request read; rebuilt only when one changes. */
export async function getGitHubAdapter(): Promise<GitHubAdapter> {
  const [privateKey, webhookSecret] = await Promise.all([
    readGitHubAppPrivateKey('standard'),
    readGitHubAppWebhookSecret('standard'),
  ]);
  return githubAdapterFor(privateKey, webhookSecret);
}
