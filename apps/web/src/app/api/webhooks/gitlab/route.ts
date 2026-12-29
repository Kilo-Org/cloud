import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { verifyGitLabWebhookToken } from '@/lib/integrations/platforms/gitlab/adapter';
import { MergeRequestPayloadSchema } from '@/lib/integrations/platforms/gitlab/webhook-schemas';
import {
  findGitLabIntegrationByWebhookToken,
  getIntegrationById,
  isPlatformIntegrationOwnerActive,
} from '@/lib/integrations/db/platform-integrations';
import {
  deriveGitLabProjectWebhookToken,
  selectGitLabProjectWebhookSigningKey,
  gitLabProjectWebhookQuery,
} from '@/lib/integrations/platforms/gitlab/project-webhook-auth';
import { normalizeGitLabInstanceUrl } from '@/lib/integrations/platforms/gitlab/instance-url';
import { z } from 'zod';
import { handleMergeRequest } from '@/lib/integrations/platforms/gitlab/webhook-handlers';
import { PLATFORM, GITLAB_EVENT, GITLAB_ACTION } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationActive } from '@/lib/integrations/core/health';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  logWebhookEvent,
  releaseWebhookEvent,
  updateWebhookEvent,
  type WebhookEventRef,
} from '@/lib/integrations/db/webhook-events';
import type { Owner } from '@/lib/integrations/core/types';
import { redactSensitiveHeaders } from '@kilocode/worker-utils/redact-headers';
import { readBoundedRequestBytes } from '@/lib/auth/bounded-json';

/** GitLab payloads carry full merge request and note bodies, like GitHub's. */
const MAX_WEBHOOK_BODY_BYTES = 4 * 1024 * 1024;

const projectWebhookMetadata = z.object({
  webhook_secret: z.string().min(1),
  gitlab_instance_url: z.string().optional(),
});

/**
 * GitLab Webhook Handler
 * Thin routing layer that:
 * 1. Verifies webhook token (X-Gitlab-Token header)
 * 2. Parses the event
 * 3. Routes to appropriate handler
 * 4. Handles errors
 *
 * GitLab webhooks use a simple secret token for verification (not HMAC like GitHub).
 * The token is configured per-project in GitLab and stored in our integration metadata.
 */
export async function POST(request: NextRequest) {
  let claimedDelivery: { event: WebhookEventRef; signature: string } | undefined;

  const releaseClaimedDelivery = async () => {
    if (!claimedDelivery) return;
    const { event, signature } = claimedDelivery;
    claimedDelivery = undefined;
    try {
      await releaseWebhookEvent(event, signature);
    } catch (error) {
      logExceptInTest('Error releasing webhook event:', error);
      captureException(error, {
        tags: { source: 'gitlab_webhook_event_release' },
      });
    }
  };

  try {
    // 1. Get the webhook token from header
    const webhookToken = request.headers.get('x-gitlab-token');

    if (!webhookToken) {
      logExceptInTest('Missing X-Gitlab-Token header');
      return new NextResponse('Unauthorized - Missing token', { status: 401 });
    }

    const query = request.nextUrl.searchParams;
    const scoped = query.has('integration') || query.has('project');
    const target = scoped
      ? gitLabProjectWebhookQuery.safeParse(Object.fromEntries(query))
      : undefined;
    if (target && (!target.success || [...query].length !== 2)) {
      return new NextResponse('Unauthorized - Invalid webhook target', { status: 401 });
    }

    const projectIntegration = target?.success
      ? await getIntegrationById(target.data.integration)
      : undefined;
    const metadata = projectWebhookMetadata.safeParse(projectIntegration?.metadata);
    const binding =
      target?.success && projectIntegration?.platform === PLATFORM.GITLAB && metadata.success
        ? {
            integration: projectIntegration,
            projectId: target.data.project,
            instanceUrl: normalizeGitLabInstanceUrl(metadata.data.gitlab_instance_url),
          }
        : undefined;
    const signing = binding ? await selectGitLabProjectWebhookSigningKey(webhookToken) : null;
    const integration = target?.success
      ? binding && metadata.success && signing
        ? {
            ...binding.integration,
            webhook_secret: deriveGitLabProjectWebhookToken(
              signing,
              metadata.data.webhook_secret,
              binding.integration.id,
              binding.projectId,
              binding.instanceUrl
            ),
          }
        : null
      : await findGitLabIntegrationByWebhookToken(webhookToken);

    if (!integration) {
      logExceptInTest('No integration found for webhook token');
      return new NextResponse('Unauthorized - Invalid token', { status: 401 });
    }

    // Get the expected token from the resolved integration
    const expectedToken = integration.webhook_secret;

    // Verify the token matches (double-check with a constant-time comparison)
    if (!verifyGitLabWebhookToken(webhookToken, expectedToken)) {
      logExceptInTest('Webhook token verification failed');
      return new NextResponse('Unauthorized', { status: 401 });
    }

    // 3. Only an active integration may act for its owner
    if (!isPlatformIntegrationActive(integration)) {
      logExceptInTest('Integration not active, skipping event');
      return NextResponse.json({ message: 'Integration suspended' }, { status: 200 });
    }

    // A deleted organization or blocked personal owner must not act through its integration
    if (!(await isPlatformIntegrationOwnerActive(integration))) {
      logExceptInTest('Integration owner not active, skipping event');
      return NextResponse.json({ message: 'Integration unavailable' }, { status: 200 });
    }

    // 4. Parse JSON payload
    const read = await readBoundedRequestBytes(request, MAX_WEBHOOK_BODY_BYTES);
    if (!read.ok) {
      return read.reason === 'too_large'
        ? NextResponse.json({ error: 'Payload too large' }, { status: 413 })
        : NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch (error) {
      const rawErrorName =
        typeof error === 'object' && error !== null
          ? (error as { name?: unknown }).name
          : undefined;
      const errorName =
        typeof rawErrorName === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(rawErrorName)
          ? rawErrorName
          : 'Error';
      const sanitizedError = new Error('Failed to parse GitLab webhook JSON payload');
      sanitizedError.name = errorName;
      logExceptInTest('Error parsing GitLab webhook JSON body');
      captureException(sanitizedError, {
        tags: { source: 'gitlab_webhook_parse_json' },
      });
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    // 5. Get event type from header
    const eventType = request.headers.get('x-gitlab-event') || '';
    const eventSignature = request.headers.get('x-gitlab-event-uuid') || crypto.randomUUID();
    const deliverySignature = binding
      ? `gitlab:${binding.integration.id}:${binding.projectId}:${eventSignature}`
      : `gitlab:${integration.id}:legacy:${eventSignature}`;
    const headers = redactSensitiveHeaders(Object.fromEntries(request.headers));

    if (!eventType) {
      return NextResponse.json({ error: 'Missing X-Gitlab-Event header' }, { status: 400 });
    }

    logExceptInTest('GitLab webhook received:', {
      eventType,
      integrationId: integration.id,
    });

    // 6. Helper function to log webhook events
    const logWebhook = async (action: string) => {
      try {
        // Determine owner from integration
        const owner = integration.owned_by_organization_id
          ? { type: 'org' as const, id: integration.owned_by_organization_id }
          : ({ type: 'user' as const, id: integration.owned_by_user_id } as Owner);

        const { event, isDuplicate } = await logWebhookEvent({
          owner,
          platform: PLATFORM.GITLAB,
          event_type: eventType,
          event_action: action,
          payload,
          headers,
          event_signature: deliverySignature,
        });

        if (isDuplicate) {
          logExceptInTest('Duplicate webhook event detected');
          return { isDuplicate: true, webhookEvent: event };
        }
        return { isDuplicate: false, webhookEvent: event };
      } catch (error) {
        logExceptInTest('Error logging webhook event:', error);
        captureException(error, {
          tags: { source: 'gitlab_webhook_event_logging' },
          extra: { event_type: eventType, event_action: action },
        });
        return { isDuplicate: false, webhookEvent: undefined };
      }
    };

    // 7. Route based on event type

    // Handle Merge Request events
    if (eventType === GITLAB_EVENT.MERGE_REQUEST) {
      const parseResult = MergeRequestPayloadSchema.safeParse(payload);
      if (!parseResult.success) {
        logExceptInTest('Invalid merge_request payload:', parseResult.error);
        captureMessage('Invalid GitLab webhook payload structure', {
          level: 'error',
          tags: { source: 'gitlab_webhook_validation', event: 'merge_request' },
          extra: { errors: parseResult.error.issues },
        });
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
      }
      if (
        binding &&
        (parseResult.data.project.id !== binding.projectId ||
          parseResult.data.object_attributes.target_project_id !== binding.projectId)
      ) {
        return NextResponse.json(
          { error: 'Webhook target does not match merge request' },
          { status: 403 }
        );
      }

      const action = parseResult.data.object_attributes.action || 'unknown';

      // Filter out closed/merged events - we don't log or process them
      if (action === GITLAB_ACTION.CLOSE || action === GITLAB_ACTION.MERGE) {
        return NextResponse.json({ message: 'Event received' }, { status: 200 });
      }

      // Claim the delivery before any handler work so duplicates and retries short-circuit.
      const logResult = await logWebhook(action);
      if (logResult.isDuplicate) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }
      if (logResult.webhookEvent) {
        claimedDelivery = { event: logResult.webhookEvent, signature: deliverySignature };
      }

      const result = binding
        ? await handleMergeRequest(parseResult.data, integration, binding)
        : await handleMergeRequest(parseResult.data, integration);

      // Mark webhook event as processed
      if (logResult?.webhookEvent && result.ok) {
        try {
          await updateWebhookEvent(logResult.webhookEvent, {
            processed: true,
            processed_at: new Date().toISOString(),
            handlers_triggered: ['code_review'],
            errors: null,
          });
        } catch (error) {
          logExceptInTest('Error updating webhook event:', error);
          captureException(error, {
            tags: { source: 'gitlab_webhook_event_update' },
            extra: {
              event_id: logResult.webhookEvent.id,
              event_created_at: logResult.webhookEvent.createdAt,
              event_type: eventType,
              event_action: action,
              integration_id: integration.id,
            },
          });
        }
      }

      // Transient server failures must remain retryable: release the claim so a GitLab retry
      // runs the handler instead of being short-circuited as a duplicate.
      if (!result.ok && result.status >= 500) {
        await releaseClaimedDelivery();
      }

      return result;
    }

    // Handle Push events (for future use - e.g., branch protection, CI triggers)
    if (eventType === GITLAB_EVENT.PUSH) {
      logExceptInTest('Push event received, not yet implemented');
      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    // Handle Note (comment) events (for future use - e.g., responding to review comments)
    if (eventType === GITLAB_EVENT.NOTE) {
      logExceptInTest('Note event received, not yet implemented');
      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    // Handle Pipeline events (for future use - e.g., CI status updates)
    if (eventType === GITLAB_EVENT.PIPELINE) {
      logExceptInTest('Pipeline event received, not yet implemented');
      return NextResponse.json({ message: 'Event received' }, { status: 200 });
    }

    // Default: acknowledge receipt
    logExceptInTest('Unhandled GitLab event type:', eventType);
    return NextResponse.json({ message: 'Event received' }, { status: 200 });
  } catch (error) {
    await releaseClaimedDelivery();
    logExceptInTest('GitLab webhook error:', error);
    captureException(error, {
      tags: { source: 'gitlab_webhook_handler' },
    });
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}
