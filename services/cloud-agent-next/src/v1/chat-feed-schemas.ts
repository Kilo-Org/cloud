import { z } from 'zod';
import {
  CHAT_EVENT_MAX_LIMIT,
  CHAT_EVENT_MAX_WAIT_MS,
  type ChatFeedCursor,
} from '../control-plane/session/chat-event-feed.js';
import {
  DIGEST_DEFAULT_CHARS,
  DIGEST_MAX_CHARS,
  DIGEST_MIN_CHARS,
} from '../control-plane/session/turn-digest.js';

export const CHAT_EVENT_DEFAULT_LIMIT = 100;

export const chatEventsQuerySchema = z
  .strictObject({
    cursor: z.string().min(1).max(512).optional(),
    wait: z.coerce
      .number()
      .int()
      .min(0)
      .max(CHAT_EVENT_MAX_WAIT_MS / 1000)
      .default(0)
      .describe('Seconds to wait for a change when the page is empty'),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(CHAT_EVENT_MAX_LIMIT)
      .default(CHAT_EVENT_DEFAULT_LIMIT),
  })
  .describe('One page of chat entity changes');

export const chatEventItemSchema = z.strictObject({
  entityId: z.string().nullable(),
  type: z.string(),
  timestamp: z.string(),
  data: z.unknown(),
});

export const chatEventsResponseSchema = z.strictObject({
  items: z.array(chatEventItemSchema),
  cursor: z.string(),
  cursorExpired: z
    .literal(true)
    .optional()
    .describe('The cursor no longer resolves; this page starts again from the beginning'),
  hasMore: z.boolean(),
  chatStatus: z.enum(['idle', 'running', 'needs_input']),
});

export const turnDigestQuerySchema = z.strictObject({
  max: z.coerce
    .number()
    .int()
    .min(DIGEST_MIN_CHARS)
    .max(DIGEST_MAX_CHARS)
    .default(DIGEST_DEFAULT_CHARS),
});

export const turnDigestSchema = z.strictObject({
  messageId: z.string(),
  text: z.string(),
  truncated: z.boolean(),
});

export const toolRefSchema = z.strictObject({
  content: z.string(),
  truncated: z.boolean(),
  totalBytes: z.number().int().nonnegative(),
  unavailableReason: z.enum(['running', 'not_stored']).optional(),
});

const MAX_EPOCH_LENGTH = 64;

/** The opaque public cursor: `{c: mutationCursor, p: prunedThrough, e: epoch}` as base64url JSON. */
export function encodeChatCursor(cursor: ChatFeedCursor): string {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      c: cursor.mutationCursor,
      p: cursor.prunedThrough,
      e: cursor.epoch,
    })
  );
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decodeChatCursor(value: string): ChatFeedCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/')));
    if (parsed === null || typeof parsed !== 'object') return null;
    const { c, p, e } = parsed as { c?: unknown; p?: unknown; e?: unknown };
    if (typeof c !== 'number' || !Number.isSafeInteger(c) || c < 0) return null;
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0) return null;
    if (typeof e !== 'string' || e.length === 0 || e.length > MAX_EPOCH_LENGTH) return null;
    return { mutationCursor: c, prunedThrough: p, epoch: e };
  } catch {
    return null;
  }
}
