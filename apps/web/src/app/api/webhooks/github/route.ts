import { NextRequest, after } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getBot } from '@/lib/bot';
import { handleGitHubWebhookWithContext } from '@/lib/integrations/platforms/github/webhook-handler';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
} from '@/lib/integrations/github/runtime-authorization';

function cloneGitHubRequest(request: NextRequest, rawBody: string) {
  return new NextRequest(request.url, {
    method: request.method,
    headers: request.headers,
    body: rawBody,
  });
}

/**
 * Must stay strictly below GITHUB_INSTALLATION_DELIVERY_STALE_CLAIM_MS (10 minutes).
 * The shared handler reclaims a `processing` delivery receipt once it is older than
 * that window, so a dispatch allowed to run longer could be reclaimed and double-processed.
 */
export const maxDuration = 300;

/**
 * GitHub App Webhook Handler (Standard App)
 *
 * Full-featured KiloConnect app with read/write permissions.
 * Delegates to shared handler with 'standard' app type.
 */
export async function POST(request: NextRequest) {
  const { response, rawBody, installationId, runtimeAuthorization } =
    await handleGitHubWebhookWithContext(request, 'standard');
  if (!response.ok) return response;

  if (!installationId) return response;

  if (runtimeAuthorization === 'unauthorized') return response;

  if (runtimeAuthorization === 'unchecked') {
    try {
      await assertGitHubInstallationRuntimeAuthorized(installationId, 'standard');
    } catch (error) {
      if (error instanceof GitHubRuntimeAuthorizationError) return response;
      captureException(error, {
        tags: { endpoint: 'webhooks/github', source: 'chat_adapter_authorization' },
      });
      return new Response('GitHub authorization temporarily unavailable', { status: 503 });
    }
  }

  const botRequest = cloneGitHubRequest(request, rawBody);

  after(async () => {
    try {
      const response = await (
        await getBot('github')
      ).webhooks.github(botRequest, {
        waitUntil: task => after(() => task),
      });

      if (!response.ok) {
        console.warn('[GitHub Webhook] Chat adapter returned non-ok response:', {
          status: response.status,
          statusText: response.statusText,
        });
      }
    } catch (error) {
      console.error('[GitHub Webhook] Chat adapter threw:', error);
      captureException(error, {
        tags: { endpoint: 'webhooks/github', source: 'chat_adapter' },
      });
    }
  });

  return response;
}
