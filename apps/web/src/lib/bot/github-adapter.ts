import { createGitHubAdapter, type GitHubAdapter } from '@chat-adapter/github';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { verifyGitHubWebhookSignature } from '@/lib/integrations/platforms/github/adapter';
import { getStandardGitHubAppBotUserIdForEnv } from '@/lib/integrations/platforms/github/app-identity';

let cached:
  | {
      appId: string;
      privateKey: string;
      botUserId: number;
      adapter: GitHubAdapter;
    }
  | undefined;

/**
 * Shares the route's verifier so a delivery signed with the previous secret is accepted too.
 * An unconfigured secret throws instead of answering `false`: the adapter logs a thrown
 * verifier error, while a plain `false` would be an unlogged 401.
 */
export async function verifyStandardAppDelivery(request: Request, body: string): Promise<boolean> {
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature) return false;
  const status = await verifyGitHubWebhookSignature(body, signature, 'standard');
  if (status === 'unconfigured') {
    throw new Error('GitHub standard app webhook secret is not configured');
  }
  return status === 'valid';
}

export async function getGitHubAdapter() {
  const [privateKey, webhookSecret] = await Promise.all([
    readServerSecret('GITHUB_APP_PRIVATE_KEY'),
    readServerSecret('GITHUB_APP_WEBHOOK_SECRET'),
  ]).catch(() => {
    throw new Error('GitHub adapter credentials unavailable');
  });
  // The adapter verifies through the shared verifier, but a deployment without the active
  // secret must still fail here rather than build an adapter that refuses every delivery.
  if (!webhookSecret) throw new Error('GitHub adapter credentials unavailable');
  const appId = process.env.GITHUB_APP_ID || '';
  const botUserId = Number(getStandardGitHubAppBotUserIdForEnv());
  if (
    cached?.appId === appId &&
    cached.privateKey === privateKey &&
    cached.botUserId === botUserId
  ) {
    return cached.adapter;
  }
  const adapter = createGitHubAdapter({
    appId,
    privateKey,
    webhookVerifier: verifyStandardAppDelivery,
    botUserId,
    userName: process.env.NODE_ENV === 'development' ? 'kilocode-dev' : 'kilocode-bot',
  });
  cached = { appId, privateKey, botUserId, adapter };
  return adapter;
}
