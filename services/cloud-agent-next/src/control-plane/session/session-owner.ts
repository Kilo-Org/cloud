import type { SessionEventQueries } from './event-queries.js';
import type { PartTextBuffer } from './part-text-buffer.js';
import { storedEventSessionId } from './stored-event-payload.js';

export function hasOwner(owner: unknown): boolean {
  return typeof owner === 'string' && owner.length > 0;
}

export function conflictsWithOwner(owner: unknown, sessionId: string): boolean {
  return hasOwner(owner) && owner !== sessionId;
}

export function partSessionId(part: Record<string, unknown>): unknown {
  return part.sessionID;
}

export function hasConflictingMessagePartOwner(
  queries: SessionEventQueries,
  partText: PartTextBuffer,
  messageId: string,
  sessionId: string
): boolean {
  if (partText.partSessionIds(messageId).some(owner => conflictsWithOwner(owner, sessionId))) {
    return true;
  }
  return queries
    .findPayloadsByEntityPrefix(`part/${messageId}/`)
    .some(payload => conflictsWithOwner(storedEventSessionId(payload), sessionId));
}
