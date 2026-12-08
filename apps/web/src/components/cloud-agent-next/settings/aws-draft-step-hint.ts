import type { QueryClient } from '@tanstack/react-query';

/**
 * The last waiting reason seen for the open AWS setup draft. It lives in a module-level map keyed
 * by the current QueryClient, so it survives a remount of the Compute panel (closing and reopening
 * the settings dialog, or switching tabs) without a React Query cache entry that idle eviction can
 * remove. There is one hint per owner for the lifetime of the QueryClient.
 *
 * `since` is when this draft was first observed. A validate submission from before that moment
 * belongs to an earlier draft, so it can neither be shown nor recorded for this one.
 */
export type AwsDraftStepHint = { generation: string; since: number; reason?: string };

const hintsByOwner = new WeakMap<QueryClient, Map<string, AwsDraftStepHint>>();

function ownerKey(organizationId?: string): string {
  return organizationId ?? 'personal';
}

function hintsFor(cache: QueryClient): Map<string, AwsDraftStepHint> {
  let hints = hintsByOwner.get(cache);
  if (!hints) {
    hints = new Map();
    hintsByOwner.set(cache, hints);
  }
  return hints;
}

export function getAwsDraftStepHint(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string | null
): AwsDraftStepHint | null {
  if (!generation) return null;
  const hint = hintsFor(cache).get(ownerKey(organizationId));
  return hint?.generation === generation ? hint : null;
}

export function hasOtherDraftStepHint(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string | null
): boolean {
  if (!generation) return false;
  const hint = hintsFor(cache).get(ownerKey(organizationId));
  return hint !== undefined && hint.generation !== generation;
}

/**
 * Record the reason for the current draft. A new generation starts a fresh entry with the current
 * time, and the reason is only stored when the submission happened after that start. A late
 * result from a discarded draft is therefore dropped instead of seeding its replacement.
 */
export function recordAwsDraftStepHint(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string,
  submittedAt: number,
  reason: string | undefined
): void {
  const hints = hintsFor(cache);
  const key = ownerKey(organizationId);
  const hint = hints.get(key);
  if (!hint) {
    hints.set(key, { generation, since: 0, ...(reason === undefined ? {} : { reason }) });
    return;
  }
  if (hint.generation !== generation) {
    hints.set(key, { generation, since: Date.now() });
    return;
  }
  if (!reason || submittedAt < hint.since) return;
  if (hint.reason === reason) return;
  hints.set(key, { ...hint, reason });
}
