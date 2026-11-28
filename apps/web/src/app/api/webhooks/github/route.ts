import { NextRequest, after } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getBot } from '@/lib/bot';
import { handleGitHubWebhook } from '@/lib/integrations/platforms/github/webhook-handler';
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

function getGitHubInstallationId(rawBody: string): string | null {
  try {
    const payload: unknown = JSON.parse(rawBody);
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'installation' in payload &&
      typeof payload.installation === 'object' &&
      payload.installation !== null &&
      'id' in payload.installation &&
      (typeof payload.installation.id === 'number' || typeof payload.installation.id === 'string')
    ) {
      return payload.installation.id.toString();
    }
  } catch {
    return null;
  }
  return null;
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
  const rawBody = await request.text();

  const botRequest = cloneGitHubRequest(request, rawBody);

  const response = await handleGitHubWebhook(cloneGitHubRequest(request, rawBody), 'standard');
  if (!response.ok) return response;

  // The delivery is authenticated from here on, so its payload may be read.
  const installationId = getGitHubInstallationId(rawBody);
  if (!installationId) return response;
  try {
    await assertGitHubInstallationRuntimeAuthorized(installationId, 'standard');
  } catch (error) {
    if (error instanceof GitHubRuntimeAuthorizationError) return response;
    captureException(error, {
      tags: { endpoint: 'webhooks/github', source: 'chat_adapter_authorization' },
    });
    return new Response('GitHub authorization temporarily unavailable', { status: 503 });
  }

  // Resolved inside the request: the bot's secrets are read with this request's identity.
  const bot = await getBot().catch((error: unknown) => {
    reportChatAdapterError(error);
    return null;
  });
  if (!bot) return response;

  after(async () => {
    try {
      const response = await bot.webhooks.github(botRequest, {
        waitUntil: task => after(() => task),
      });

      if (!response.ok) {
        console.warn('[GitHub Webhook] Chat adapter returned non-ok response:', {
          status: response.status,
          statusText: response.statusText,
        });
      }
    } catch (error) {
      reportChatAdapterError(error);
    }
  });

  return response;
}

function reportChatAdapterError(error: unknown): void {
  console.error('[GitHub Webhook] Chat adapter threw:', error);
  captureException(error, {
    tags: { endpoint: 'webhooks/github', source: 'chat_adapter' },
  });
}
