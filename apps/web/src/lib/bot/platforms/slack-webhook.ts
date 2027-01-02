import crypto from 'node:crypto';
import type { Chat } from 'chat';
import type { SlackAdapter } from '@chat-adapter/slack';
import { captureException } from '@sentry/nextjs';
import { unlinkTeamKiloUsers } from '@/lib/bot-identity';
import {
  deleteInstallationByTeamId,
  deleteSlackAdapterInstallation,
  ensureSlackAdapterInstallation,
} from '@/lib/integrations/slack-service';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { createSignedWebhookHandler } from '@/lib/bot/platforms/signed-webhook';

const SLACK_SIGNATURE_VERSION = 'v0';
const SLACK_SIGNATURE_TOLERANCE_SECONDS = 60 * 5;

type SlackAppUninstalledEvent = {
  type: 'event_callback';
  event: {
    type: 'app_uninstalled';
  };
};

type SlackInstallationIdentity = {
  teamId: string | null;
  enterpriseId: string | null;
  enterpriseInstallFlag: boolean | null;
};

async function verifySlackSignature(body: string, request: Request): Promise<boolean> {
  const timestamp = request.headers.get('x-slack-request-timestamp');
  const signature = request.headers.get('x-slack-signature');

  if (!timestamp || !signature) return false;

  const timestampSeconds = Number.parseInt(timestamp, 10);
  if (Number.isNaN(timestampSeconds)) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > SLACK_SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const signingSecret = await readServerSecret('SLACK_SIGNING_SECRET');
  if (!signingSecret) return false;

  const signatureBaseString = `${SLACK_SIGNATURE_VERSION}:${timestamp}:${body}`;
  const expectedSignature = `${SLACK_SIGNATURE_VERSION}=${crypto
    .createHmac('sha256', signingSecret)
    .update(signatureBaseString)
    .digest('hex')}`;

  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
  } catch {
    return false;
  }
}

function isSlackAppUninstalledEvent(value: unknown): value is SlackAppUninstalledEvent {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'event_callback' &&
    'event' in value &&
    !!value.event &&
    typeof value.event === 'object' &&
    'type' in value.event &&
    value.event.type === 'app_uninstalled'
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSlackJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * Slack interactivity and slash-command requests arrive as
 * `application/x-www-form-urlencoded`: either a JSON `payload` field or flat
 * fields such as `team_id`. Normalise both into the shape
 * `getSlackInstallationIdentity` reads so repair is not skipped.
 */
function parseSlackFormBody(body: string): unknown {
  const params = new URLSearchParams(body);
  const rawPayload = params.get('payload');
  if (rawPayload !== null) {
    return parseSlackJson(rawPayload);
  }

  const record: Record<string, unknown> = {};
  const teamId = params.get('team_id');
  if (teamId) record.team_id = teamId;
  const enterpriseId = params.get('enterprise_id');
  if (enterpriseId) record.enterprise_id = enterpriseId;
  const isEnterpriseInstall = params.get('is_enterprise_install');
  if (isEnterpriseInstall === 'true') {
    record.is_enterprise_install = true;
  } else if (isEnterpriseInstall === 'false') {
    record.is_enterprise_install = false;
  }
  return Object.keys(record).length > 0 ? record : null;
}

function getSlackInstallationIdentity(value: unknown): SlackInstallationIdentity | null {
  const record = asRecord(value);
  if (!record) return null;

  const authorizations = Array.isArray(record.authorizations) ? record.authorizations : [];
  const authorization = asRecord(authorizations[0]);
  const team = asRecord(record.team);
  const enterprise = asRecord(record.enterprise);

  const teamId =
    stringField(record, 'team_id') ??
    stringField(team, 'id') ??
    stringField(authorization, 'team_id');
  const enterpriseId =
    stringField(record, 'enterprise_id') ??
    stringField(enterprise, 'id') ??
    stringField(authorization, 'enterprise_id');
  const enterpriseInstallFlag =
    typeof authorization?.is_enterprise_install === 'boolean'
      ? authorization.is_enterprise_install
      : typeof record.is_enterprise_install === 'boolean'
        ? record.is_enterprise_install
        : null;

  return { teamId, enterpriseId, enterpriseInstallFlag };
}

/**
 * Resolve the installation key the adapter store uses for a Slack webhook
 * event: the enterprise id for an org-wide install, otherwise the team id.
 * Returns null for events that carry no workspace identity.
 */
function getSlackInstallationId(identity: SlackInstallationIdentity | null): string | null {
  if (!identity) return null;

  // Only an explicit enterprise-install flag resolves to the enterprise id.
  // Grid events for workspace-level installs can carry both ids
  // without `is_enterprise_install: false`; keying those to the enterprise id
  // would miss the workspace installation stored under the team id.
  return identity.enterpriseInstallFlag === true
    ? (identity.enterpriseId ?? identity.teamId)
    : (identity.teamId ?? identity.enterpriseId);
}

/**
 * Returns a webhook handler that verifies the Slack signature, peels off the
 * `app_uninstalled` event for our own cleanup, and forwards everything else to
 * the Slack adapter.
 */
export function createSlackWebhookHandler(chat: Chat, slackAdapter: SlackAdapter) {
  return createSignedWebhookHandler(
    verifySlackSignature,
    async (body, request, options): Promise<Response> => {
      await chat.initialize();

      const jsonData = parseSlackJson(body);
      const eventData = jsonData ?? parseSlackFormBody(body);

      const identity = getSlackInstallationIdentity(eventData);
      const installationId = getSlackInstallationId(identity);
      const teamId = identity?.teamId ?? null;
      const enterpriseId = identity?.enterpriseId ?? null;
      const enterpriseInstallFlag = identity?.enterpriseInstallFlag ?? null;
      const canCleanUpUninstall = !(enterpriseInstallFlag === false && !teamId);
      if (isSlackAppUninstalledEvent(eventData) && installationId && canCleanUpUninstall) {
        let cleanupInstallationId: string = installationId;
        try {
          const deleteOptions = {
            deleteChatSdkInstallation: (
              targetId: string,
              context?: Parameters<typeof deleteSlackAdapterInstallation>[2]
            ) => deleteSlackAdapterInstallation(targetId, slackAdapter, context),
          };
          const deleted = await deleteInstallationByTeamId(installationId, deleteOptions);
          await unlinkTeamKiloUsers(chat.getState(), PLATFORM.SLACK, installationId);

          if (enterpriseInstallFlag === true && teamId && teamId !== installationId) {
            await unlinkTeamKiloUsers(chat.getState(), PLATFORM.SLACK, teamId);
          } else if (
            enterpriseInstallFlag === null &&
            teamId &&
            enterpriseId &&
            enterpriseId !== teamId &&
            installationId === teamId &&
            deleted.deleted === false
          ) {
            cleanupInstallationId = enterpriseId;
            await deleteInstallationByTeamId(enterpriseId, deleteOptions);
            await unlinkTeamKiloUsers(chat.getState(), PLATFORM.SLACK, enterpriseId);
          }
        } catch (error) {
          // Every cleanup step is idempotent, so Slack's redelivery finishes it.
          captureException(error, {
            tags: { component: 'kilo-bot', op: 'slack-app-uninstalled' },
            extra: { installationId: cleanupInstallationId },
          });
          return new Response('Service unavailable', { status: 503 });
        }

        return new Response('ok', { status: 200 });
      }

      // Repair a Chat SDK installation left missing or stale by a failed
      // post-commit sync before the adapter resolves the workspace. A repair
      // failure is reported and the event still reaches the adapter, so a
      // database or key outage does not block deliveries the adapter can handle.
      // A body without a workspace identity (or an unparseable body) still
      // reaches the adapter; repair is best-effort before forwarding.
      if (installationId) {
        try {
          await ensureSlackAdapterInstallation(installationId, slackAdapter);
        } catch (error) {
          captureException(error, {
            tags: { component: 'kilo-bot', op: 'slack-webhook-repair' },
            extra: { installationId },
          });
        }
      }

      return slackAdapter.handleWebhook(request, options);
    }
  );
}
