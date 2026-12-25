import { NextRequest, after } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getBot } from '@/lib/bot';
import { handleGitHubWebhookWithContext } from '@/lib/integrations/platforms/github/webhook-handler';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
} from '@/lib/integrations/github/runtime-authorization';
import { GITHUB_EVENT } from '@/lib/integrations/core/constants';
import {
  runInGitHubRuntimeAuthorizationScope,
  type GitHubRuntimeAuthorizationScope,
} from '@/lib/integrations/github/runtime-authorization-scope';

function runInRuntimeAuthorizationScope<T>(
  scope: GitHubRuntimeAuthorizationScope | undefined,
  fn: () => T
): T {
  return scope ? runInGitHubRuntimeAuthorizationScope(scope, fn) : fn();
}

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
  const { response, rawBody, installationId, runtimeAuthorization, runtimeAuthorizationScope } =
    await handleGitHubWebhookWithContext(request, 'standard');
  if (!response.ok) return response;

  // @chat-adapter/github@4.36.0 only dispatches issue_comment and
  // pull_request_review_comment events; skip cloning, fallback auth, and
  // after() for other deliveries so they do not re-verify or write Redis.
  const eventType = request.headers.get('x-github-event');
  if (
    eventType !== GITHUB_EVENT.ISSUE_COMMENT &&
    eventType !== GITHUB_EVENT.PULL_REQUEST_REVIEW_COMMENT
  ) {
    return response;
  }

  if (!installationId) return response;

  if (runtimeAuthorization === 'unauthorized') return response;

  if (runtimeAuthorization === 'unchecked') {
    try {
      await runInRuntimeAuthorizationScope(runtimeAuthorizationScope, () =>
        assertGitHubInstallationRuntimeAuthorized(installationId, 'standard')
      );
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
    await runInRuntimeAuthorizationScope(runtimeAuthorizationScope, async () => {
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
  });

  return response;
}
