/** Durable Object storage namespace for push idempotency records. */
export const PUSH_IDEMPOTENCY_STORAGE_PREFIX = 'idem:';

/** Idempotency-key namespace for agent briefing pushes (one per local morning). */
export const AGENT_BRIEFING_IDEMPOTENCY_KEY_PREFIX = 'agent-briefing:';

/** Ordinary push idempotency retention (1 hour). */
export const ORDINARY_PUSH_IDEMPOTENCY_TTL_MS = 60 * 60 * 1000;

/** Agent briefing retention (48 hours), because a morning outlives the ordinary window. */
export const AGENT_BRIEFING_PUSH_IDEMPOTENCY_TTL_MS = 48 * 60 * 60 * 1000;

const AGENT_BRIEFING_IDEMPOTENCY_STORAGE_PREFIX = `${PUSH_IDEMPOTENCY_STORAGE_PREFIX}${AGENT_BRIEFING_IDEMPOTENCY_KEY_PREFIX}`;

/** Canonical idempotency key for an agent briefing's local date. */
export function agentBriefingIdempotencyKey(localDate: string): string {
  return `${AGENT_BRIEFING_IDEMPOTENCY_KEY_PREFIX}${localDate}`;
}

/** Canonical Durable Object storage key for an idempotency key. */
export function pushIdempotencyStorageKey(idempotencyKey: string): string {
  return `${PUSH_IDEMPOTENCY_STORAGE_PREFIX}${idempotencyKey}`;
}

/** Retention TTL for a stored push idempotency record, derived from the shared prefixes. */
export function pushIdempotencyTtlMs(storageKey: string): number {
  return storageKey.startsWith(AGENT_BRIEFING_IDEMPOTENCY_STORAGE_PREFIX)
    ? AGENT_BRIEFING_PUSH_IDEMPOTENCY_TTL_MS
    : ORDINARY_PUSH_IDEMPOTENCY_TTL_MS;
}
