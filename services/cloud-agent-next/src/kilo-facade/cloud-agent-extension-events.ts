import {
  CLOUD_STATUS_TYPES,
  PREPARING_STEPS,
  type CloudStatusType,
  type PreparingStep,
} from '../shared/protocol.js';

export type PublicCloudAgentStatusStep = PreparingStep;

/**
 * Stable public Cloud Agent extension events carried by the global feed and by
 * native session streams.
 *
 * `cloud.message.completed` and `cloud.message.failed` describe one message's
 * lifecycle, never global session idleness. The terminal variants expose the
 * message identity, terminal status, delivery state, and acceptance result.
 * Raw `reason`/`error` text is intentionally not part of this contract; a
 * client that needs a sanitized failure code reads it from the preparation
 * snapshot on the system feed.
 *
 * Native session streams add `directory` beside these properties.
 */
export type PublicCloudAgentExtensionEvent =
  | {
      type: 'cloud.message.queued';
      properties: { sessionID: string; messageId: string; delivery: 'queued' };
    }
  | {
      type: 'cloud.message.sent';
      properties: { sessionID: string; messageId: string; delivery: 'sent' };
    }
  | {
      type: 'cloud.message.completed';
      properties: {
        sessionID: string;
        messageId: string;
        status: 'completed';
        delivery: 'sent';
        accepted: true;
      };
    }
  | {
      type: 'cloud.message.failed';
      properties: {
        sessionID: string;
        messageId: string;
        status: 'failed' | 'interrupted';
        delivery: 'queued' | 'sent';
        accepted: boolean;
      };
    }
  | {
      type: 'cloud.status';
      properties: {
        sessionID: string;
        cloudStatus: {
          type: CloudStatusType;
          step?: PublicCloudAgentStatusStep;
        };
      };
    };

const FORWARDED_SOURCE_EVENT_TYPES = new Set([
  'cloud.message.queued',
  'cloud.message.sent',
  'cloud.message.completed',
  'cloud.message.failed',
  'cloud.status',
]);

export function isPublicCloudAgentExtensionSourceType(streamEventType: string): boolean {
  return FORWARDED_SOURCE_EVENT_TYPES.has(streamEventType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function messageIdFromPayload(payload: Record<string, unknown>): string | undefined {
  return typeof payload.messageId === 'string' && payload.messageId.length > 0
    ? payload.messageId
    : undefined;
}

const CLOUD_STATUS_TYPE_SET: ReadonlySet<unknown> = new Set(CLOUD_STATUS_TYPES);
const PREPARING_STEP_SET: ReadonlySet<unknown> = new Set(PREPARING_STEPS);

function isCloudStatusType(value: unknown): value is CloudStatusType {
  return CLOUD_STATUS_TYPE_SET.has(value);
}

function isCloudStatusStep(value: unknown): value is PublicCloudAgentStatusStep {
  return PREPARING_STEP_SET.has(value);
}

export function projectPublicCloudAgentExtensionEvent(
  event: { stream_event_type: string; payload: unknown },
  kiloSessionId: string
): PublicCloudAgentExtensionEvent | null {
  const payload = event.payload;
  if (!isRecord(payload)) return null;

  if (event.stream_event_type === 'cloud.status') {
    const cloudStatus = payload.cloudStatus;
    if (!isRecord(cloudStatus) || !isCloudStatusType(cloudStatus.type)) return null;
    return {
      type: 'cloud.status',
      properties: {
        sessionID: kiloSessionId,
        cloudStatus: {
          type: cloudStatus.type,
          ...(isCloudStatusStep(cloudStatus.step) ? { step: cloudStatus.step } : {}),
        },
      },
    };
  }

  const messageId = messageIdFromPayload(payload);
  if (!messageId) return null;

  switch (event.stream_event_type) {
    case 'cloud.message.queued':
      return {
        type: 'cloud.message.queued',
        properties: { sessionID: kiloSessionId, messageId, delivery: 'queued' },
      };
    case 'cloud.message.sent':
      return {
        type: 'cloud.message.sent',
        properties: { sessionID: kiloSessionId, messageId, delivery: 'sent' },
      };
    case 'cloud.message.completed':
      if (payload.status !== 'completed') return null;
      return {
        type: 'cloud.message.completed',
        properties: {
          sessionID: kiloSessionId,
          messageId,
          status: 'completed',
          delivery: 'sent',
          accepted: true,
        },
      };
    case 'cloud.message.failed': {
      const status = payload.status;
      const delivery = payload.delivery;
      if (
        (status !== 'failed' && status !== 'interrupted') ||
        (delivery !== 'queued' && delivery !== 'sent') ||
        typeof payload.accepted !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'cloud.message.failed',
        properties: {
          sessionID: kiloSessionId,
          messageId,
          status,
          delivery,
          accepted: payload.accepted,
        },
      };
    }
    default:
      return null;
  }
}
