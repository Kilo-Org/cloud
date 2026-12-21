import crypto from 'node:crypto';
import type { Chat } from 'chat';
import type { LinearAdapter } from '@chat-adapter/linear';
import { captureException } from '@sentry/nextjs';
import { unlinkTeamKiloUsers } from '@/lib/bot-identity';
import { deleteInstallationByOrganizationId } from '@/lib/integrations/linear-service';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  getLinearWebhookRefreshWorkspaceId,
  instrumentLinearAdapterRefresh,
  withLinearWebhookRefreshObservation,
} from '@/lib/bot/platforms/linear-webhook-refresh';
import { createSignedWebhookHandler } from '@/lib/bot/platforms/signed-webhook';

/**
 * Linear's documented webhook scheme:
 *
 *   linear-signature = hex(hmac-sha256(webhook_secret, raw_body))
 *   freshness        = `webhookTimestamp` in the signed body, tolerance 60s
 *
 * Every accepted delivery carries a `webhookTimestamp` inside the signed body.
 * Freshness is read from that field only.
 */

const LINEAR_SIGNATURE_HEADER = 'linear-signature';
const LINEAR_TIMESTAMP_TOLERANCE_MS = 60 * 1000;

export type LinearWebhookFailureStage =
  | 'load'
  | 'initialize'
  | 'adapter_response'
  | 'adapter_throw';

export type LinearWebhookEventType =
  | 'AgentSessionEvent'
  | 'Comment'
  | 'Reaction'
  | 'OAuthApp'
  | 'other';

export function logLinearWebhookFailure(
  stage: LinearWebhookFailureStage,
  eventType: LinearWebhookEventType,
  status: number
): void {
  try {
    console.error(
      JSON.stringify({
        event: 'linear_webhook_failed',
        stage,
        eventType,
        status,
      })
    );
  } catch {
    // Diagnostics must never change the webhook outcome.
  }
}

function linearWebhookEventType(payload: unknown): LinearWebhookEventType {
  if (!payload || typeof payload !== 'object' || !('type' in payload)) return 'other';
  const type = payload.type;
  if (
    type === 'AgentSessionEvent' ||
    type === 'Comment' ||
    type === 'Reaction' ||
    type === 'OAuthApp'
  ) {
    return type;
  }
  return 'other';
}

type LinearOAuthAppRevokedPayload = {
  type: 'OAuthApp';
  action: 'revoked';
  organizationId: string;
};

async function verifyLinearSignature(rawBody: string, request: Request): Promise<boolean> {
  const signature = request.headers.get(LINEAR_SIGNATURE_HEADER);
  if (!signature) return false;

  const webhookSecret = await readServerSecret('LINEAR_WEBHOOK_SECRET');
  if (!webhookSecret) return false;

  const expectedHex = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

  const expectedBuf = Buffer.from(expectedHex);
  const signatureBuf = Buffer.from(signature);

  if (expectedBuf.length !== signatureBuf.length) return false;

  try {
    return crypto.timingSafeEqual(expectedBuf, signatureBuf);
  } catch {
    return false;
  }
}

function isFreshWebhookDelivery(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (!('webhookTimestamp' in payload)) return false;

  const webhookTimestamp = payload.webhookTimestamp;
  if (typeof webhookTimestamp !== 'number' || !Number.isFinite(webhookTimestamp)) return false;

  return Math.abs(Date.now() - webhookTimestamp) <= LINEAR_TIMESTAMP_TOLERANCE_MS;
}

function isLinearOAuthAppRevokedPayload(payload: unknown): payload is LinearOAuthAppRevokedPayload {
  return (
    !!payload &&
    typeof payload === 'object' &&
    'type' in payload &&
    payload.type === 'OAuthApp' &&
    'action' in payload &&
    payload.action === 'revoked' &&
    'organizationId' in payload &&
    typeof payload.organizationId === 'string'
  );
}

async function handleLinearOAuthAppRevoked(
  organizationId: string,
  chat: Chat,
  linearAdapter: LinearAdapter
): Promise<void> {
  try {
    // Delete the upstream adapter installation first so that if it fails we
    // keep our own `platform_integrations` row around and can retry. Adapter
    // already handles this internally on revoked events, but calling it
    // explicitly is idempotent and keeps the cleanup behaviour consistent
    // with the Slack webhook handler.
    await linearAdapter.deleteInstallation(organizationId);
    await deleteInstallationByOrganizationId(organizationId);
    await unlinkTeamKiloUsers(chat.getState(), PLATFORM.LINEAR, organizationId);
  } catch (error) {
    captureException(error, {
      level: 'error',
      tags: { component: 'kilo-bot', op: 'linear-oauth-revoked' },
      extra: { organizationId },
    });
  }
}

/**
 * Webhook handler that verifies the Linear signature, peels off `OAuthApp`
 * `revoked` events for our own cleanup, and forwards everything else to the
 * adapter's default handler.
 */
export function createLinearWebhookHandler(chat: Chat, linearAdapter: LinearAdapter) {
  instrumentLinearAdapterRefresh(linearAdapter);

  return createSignedWebhookHandler(
    verifyLinearSignature,
    async (body, request, options): Promise<Response> => {
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return new Response('Invalid signature', { status: 401 });
      }

      if (!isFreshWebhookDelivery(payload)) {
        return new Response('Invalid signature', { status: 401 });
      }

      const eventType = linearWebhookEventType(payload);
      try {
        await chat.initialize();
      } catch (error) {
        logLinearWebhookFailure('initialize', eventType, 503);
        captureException(error, {
          tags: { component: 'kilo-bot', op: 'linear-webhook', stage: 'initialize', eventType },
        });
        return new Response('Service unavailable', { status: 503 });
      }

      if (isLinearOAuthAppRevokedPayload(payload)) {
        try {
          await handleLinearOAuthAppRevoked(payload.organizationId, chat, linearAdapter);
        } catch (error) {
          console.error('[Bot] Failed to handle Linear OAuth revoke event:', error);
          captureException(error, {
            tags: { component: 'kilo-bot', op: 'linear-oauth-revoked' },
            extra: { organizationId: payload.organizationId },
          });
        }

        return new Response('ok', { status: 200 });
      }

      const dispatch = async (): Promise<Response> => {
        let response: Response;
        try {
          response = await linearAdapter.handleWebhook(request, options);
        } catch (error) {
          logLinearWebhookFailure('adapter_throw', eventType, 500);
          captureException(error, {
            tags: {
              component: 'kilo-bot',
              op: 'linear-webhook',
              stage: 'adapter_throw',
              eventType,
            },
          });
          return new Response('Internal server error', { status: 500 });
        }
        if (response.status >= 500) {
          logLinearWebhookFailure('adapter_response', eventType, response.status);
        }
        return response;
      };
      const refreshWorkspaceId = getLinearWebhookRefreshWorkspaceId(payload);
      if (refreshWorkspaceId) {
        return withLinearWebhookRefreshObservation(refreshWorkspaceId, dispatch);
      }
      return dispatch();
    }
  );
}
