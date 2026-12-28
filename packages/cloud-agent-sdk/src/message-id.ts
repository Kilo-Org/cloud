import { z } from 'zod';
import { cloudAgentSdkRuntime } from './runtime';
import {
  buildMessageId,
  MESSAGE_ID_PREFIX,
  MESSAGE_ID_RANDOM_LENGTH,
} from '@kilocode/session-ingest-contracts/message-id';

// Kilo format: msg_ + 6 bytes as hex (12 chars, time-based) + 14 base62 chars (random)
export function generateMessageId(): string {
  return buildMessageId(Date.now(), cloudAgentSdkRuntime.randomBytes(MESSAGE_ID_RANDOM_LENGTH));
}

/** A synthetic message identity derived from the native event that produced it. */
export function messageIDFromEventID(id: unknown): string {
  const eventId = z.string().startsWith('evt_').parse(id);
  return `${MESSAGE_ID_PREFIX}${eventId.slice('evt_'.length)}`;
}
