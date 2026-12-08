import type { QueryClient } from '@tanstack/react-query';

/**
 * The last waiting reason seen for the open AWS setup draft. It lives in the in-memory React Query
 * cache so it survives a remount of the Compute panel (closing and reopening the settings dialog,
 * or switching tabs), and it is keyed by owner so the personal and organization drafts never mix.
 *
 * `since` is when this draft was first observed. A validate submission from before that moment
 * belongs to an earlier draft, so it can neither be shown nor recorded for this one.
 */
export type AwsDraftStepHint = { generation: string; since: number; reason?: string };

export function awsDraftStepHintKey(organizationId?: string) {
  return ['aws-compute-draft-step-hint', organizationId ?? 'personal'] as const;
}

export function getAwsDraftStepHint(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string | null
): AwsDraftStepHint | null {
  if (!generation) return null;
  const hint = cache.getQueryData<AwsDraftStepHint>(awsDraftStepHintKey(organizationId));
  return hint?.generation === generation ? hint : null;
}

export function hasOtherDraftStepHint(
  cache: QueryClient,
  organizationId: string | undefined,
  generation: string | null
): boolean {
  if (!generation) return false;
  const hint = cache.getQueryData<AwsDraftStepHint>(awsDraftStepHintKey(organizationId));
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
  const key = awsDraftStepHintKey(organizationId);
  const hint = cache.getQueryData<AwsDraftStepHint>(key);
  if (!hint) {
    cache.setQueryData<AwsDraftStepHint>(key, {
      generation,
      since: 0,
      ...(reason === undefined ? {} : { reason }),
    });
    return;
  }
  if (hint.generation !== generation) {
    cache.setQueryData<AwsDraftStepHint>(key, { generation, since: Date.now() });
    return;
  }
  if (!reason || submittedAt < hint.since) return;
  if (hint.reason === reason) return;
  cache.setQueryData<AwsDraftStepHint>(key, { ...hint, reason });
}
