import { createGitHubAdapter, type GitHubAdapter } from '@chat-adapter/github';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { verifyGitHubWebhookSignature } from '@/lib/integrations/platforms/github/adapter';

let cached:
  | {
      appId: string;
      privateKey: string;
      adapter: GitHubAdapter;
    }
  | undefined;

/** Shares the route's verifier so a delivery signed with the previous secret is accepted too. */
async function verifyStandardAppDelivery(request: Request, body: string): Promise<boolean> {
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature) return false;
  return (await verifyGitHubWebhookSignature(body, signature, 'standard')) === 'valid';
}

export async function getGitHubAdapter() {
  const privateKey = await readServerSecret('GITHUB_APP_PRIVATE_KEY').catch(() => {
    throw new Error('GitHub adapter credentials unavailable');
  });
  const appId = process.env.GITHUB_APP_ID || '';
  if (cached?.appId === appId && cached.privateKey === privateKey) {
    return cached.adapter;
  }
  const adapter = createGitHubAdapter({
    appId,
    privateKey,
    webhookVerifier: verifyStandardAppDelivery,
    botUserId: process.env.NODE_ENV === 'development' ? 367816113 : 240665456,
    userName: process.env.NODE_ENV === 'development' ? 'kilocode-dev' : 'kilocode-bot',
  });
  cached = { appId, privateKey, adapter };
  return adapter;
}
