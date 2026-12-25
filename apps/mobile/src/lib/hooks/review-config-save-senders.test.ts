import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type ReviewConfigData } from '@/lib/code-reviewer-config';

import {
  clearReviewConfigSaveSenders,
  coalesce,
  flushPendingReviewConfigSave,
  getReviewConfigSaveDispatchMeta,
  getReviewConfigSaveSender,
  mergePendingReviewConfigPatch,
  releaseReviewConfigSave,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
  REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS,
  REVIEW_CONFIG_SAVE_SENDERS_MAX,
  reviewConfigSaveSenderCount,
  type ReviewConfigSaveVars,
  scheduleReviewConfigSend,
} from './review-config-save-senders';

function configWith(overrides: Partial<ReviewConfigData>): ReviewConfigData {
  return overrides as ReviewConfigData;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  clearReviewConfigSaveSenders();
  setSignOutActive(false);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('review config save senders', () => {
  it('merges rapid patches and flushes them once after the trailing debounce', () => {
    const sender = getReviewConfigSaveSender('org-1:github', currentAuthEpoch());
    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    sender.mutate = mutate;

    mergePendingReviewConfigPatch(sender, { focusAreas: ['security'] });
    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' });
    mergePendingReviewConfigPatch(sender, { focusAreas: ['security', 'performance'] });
    scheduleReviewConfigSend(sender);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS - 1);
    scheduleReviewConfigSend(sender);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS - 1);

    expect(mutate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0]).toEqual({
      patch: { focusAreas: ['security', 'performance'], reviewStyle: 'strict' },
      baseline: undefined,
      coalesced: true,
    });
  });

  it('flushes a pending debounced patch immediately through mutateAsync', async () => {
    const sender = getReviewConfigSaveSender('org-1:github', currentAuthEpoch());
    const mutateAsync = vi.fn<(vars: ReviewConfigSaveVars) => Promise<void>>(() =>
      Promise.resolve()
    );
    sender.mutateAsync = mutateAsync;
    const baseline = configWith({ focusAreas: ['security'] });

    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' }, { baseline });
    scheduleReviewConfigSend(sender);

    await flushPendingReviewConfigSave('org-1:github', sender.epoch);

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync.mock.calls[0]?.[0]).toEqual({
      patch: { reviewStyle: 'strict' },
      baseline,
      coalesced: true,
    });
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('drops a debounced patch when the auth epoch advances or sign-out begins', () => {
    const sender = getReviewConfigSaveSender('org-1:github', currentAuthEpoch());
    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    sender.mutate = mutate;
    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' });
    scheduleReviewConfigSend(sender);
    bumpAuthEpoch();
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(mutate).not.toHaveBeenCalled();

    const signedOut = getReviewConfigSaveSender('org-1:github', currentAuthEpoch());
    signedOut.mutate = mutate;
    mergePendingReviewConfigPatch(signedOut, { reviewStyle: 'lenient' });
    scheduleReviewConfigSend(signedOut);
    setSignOutActive(true);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('keeps a pending patch when no trigger is bound instead of discarding it', () => {
    const epoch = currentAuthEpoch();
    const sender = getReviewConfigSaveSender('org-1:github', epoch);
    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' });
    scheduleReviewConfigSend(sender);

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(sender.pendingPatch).toEqual({ reviewStyle: 'strict' });
    expect(flushPendingReviewConfigSave('org-1:github', epoch)).toBeNull();
    expect(sender.pendingPatch).toEqual({ reviewStyle: 'strict' });

    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    sender.mutate = mutate;
    scheduleReviewConfigSend(sender);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0]?.patch).toEqual({ reviewStyle: 'strict' });
  });

  it('cancels armed timers and forgets retained senders on clear', () => {
    const sender = getReviewConfigSaveSender('org-1:github', currentAuthEpoch());
    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    sender.mutate = mutate;
    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' });
    scheduleReviewConfigSend(sender);

    clearReviewConfigSaveSenders();
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(reviewConfigSaveSenderCount()).toBe(0);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('evicts idle senders past the TTL while keeping active ones', () => {
    const epoch = currentAuthEpoch();
    const idle = getReviewConfigSaveSender('idle:github', epoch);
    const active = getReviewConfigSaveSender('active:github', epoch);
    mergePendingReviewConfigPatch(active, { reviewStyle: 'strict' });

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS);
    getReviewConfigSaveSender('next:github', epoch);

    expect(reviewConfigSaveSenderCount()).toBe(2);
    expect(getReviewConfigSaveSender('active:github', epoch)).toBe(active);
    expect(getReviewConfigSaveSender('idle:github', epoch)).not.toBe(idle);
  });

  it('bounds retained senders by evicting the least recently used idle entry', () => {
    const epoch = currentAuthEpoch();
    const senders: ReturnType<typeof getReviewConfigSaveSender>[] = [];
    for (let index = 0; index < REVIEW_CONFIG_SAVE_SENDERS_MAX; index += 1) {
      senders.push(getReviewConfigSaveSender(`org-${index}:github`, epoch));
      vi.advanceTimersByTime(1);
    }
    expect(reviewConfigSaveSenderCount()).toBe(REVIEW_CONFIG_SAVE_SENDERS_MAX);

    getReviewConfigSaveSender('org-extra:github', epoch);
    expect(reviewConfigSaveSenderCount()).toBe(REVIEW_CONFIG_SAVE_SENDERS_MAX);

    const oldest = senders[0];
    if (oldest === undefined) {
      throw new Error('expected the oldest sender');
    }
    expect(getReviewConfigSaveSender('org-0:github', epoch)).not.toBe(oldest);
  });

  it('keeps simultaneous live senders until they settle, then bounds retained entries', () => {
    const epoch = currentAuthEpoch();
    const total = REVIEW_CONFIG_SAVE_SENDERS_MAX + 5;
    const sent: unknown[] = [];
    const queryClient = new QueryClient();
    for (let index = 0; index < total; index += 1) {
      const key = `org-${index}:github`;
      const sender = getReviewConfigSaveSender(key, epoch);
      sender.context = {
        scope: `org-${index}`,
        platform: 'github',
        senderKey: key,
        queryKey: ['reviewConfig', index],
        webhookWarningQueryKey: ['webhookWarning', index],
        epoch,
        refusal: { canManageBilling: false, action: undefined },
        queryClient,
      };
      sender.mutate = vars => {
        sent.push(vars.patch);
        const meta = getReviewConfigSaveDispatchMeta(vars.patch);
        if (meta !== null) {
          releaseReviewConfigSave(meta, 'success');
        }
      };
      mergePendingReviewConfigPatch(sender, {
        reviewStyle: index % 2 === 0 ? 'strict' : 'lenient',
      });
      scheduleReviewConfigSend(sender);
    }
    // Live edits make temporary room over the cap rather than dropping them.
    expect(reviewConfigSaveSenderCount()).toBe(total);

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(sent).toHaveLength(total);
    expect(reviewConfigSaveSenderCount()).toBeLessThanOrEqual(REVIEW_CONFIG_SAVE_SENDERS_MAX);
  });

  it('clears pending call options on sign-out cancellation so the sender prunes and never leaks callbacks to later reuse', async () => {
    const epoch = currentAuthEpoch();
    const queryClient = new QueryClient();
    const queryKey = ['reviewConfig', '00000000-0000-4000-8000-000000000001'];
    queryClient.setQueryData(
      queryKey,
      configWith({ reviewStyle: 'balanced', gateThreshold: 'warning' })
    );
    const discardedSuccess = vi.fn<() => void>();
    const discardedError = vi.fn<() => void>();
    const discardedSettled = vi.fn<() => void>();
    const freshSuccess = vi.fn<() => void>();
    const mutate =
      vi.fn<
        (
          vars: ReviewConfigSaveVars,
          options?: { onSuccess?: () => void; onError?: () => void; onSettled?: () => void }
        ) => void
      >();
    const mutateAsync = vi.fn<
      (
        vars: ReviewConfigSaveVars,
        options?: { onSuccess?: () => void; onError?: () => void; onSettled?: () => void }
      ) => Promise<{ success: true }>
    >((_vars, options) => {
      options?.onSuccess?.();
      options?.onSettled?.();
      return Promise.resolve({ success: true });
    });

    const coalescer = coalesce({
      senderKey: '00000000-0000-4000-8000-000000000001:github',
      epoch,
      queryKey,
      queryClient,
      mutation: { mutate, mutateAsync },
    });

    coalescer.mutate(
      { reviewStyle: 'strict' },
      { onSuccess: discardedSuccess, onError: discardedError, onSettled: discardedSettled }
    );
    setSignOutActive(true);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(mutate).not.toHaveBeenCalled();

    // Sign-out ends without changing the auth epoch: a later immediate save on
    // the same key must not inherit the cancelled edit's per-call callbacks.
    setSignOutActive(false);
    await coalescer.mutateAsync({ gateThreshold: 'critical' }, { onSuccess: freshSuccess });

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(discardedSuccess).not.toHaveBeenCalled();
    expect(discardedError).not.toHaveBeenCalled();
    expect(discardedSettled).not.toHaveBeenCalled();
    expect(freshSuccess).toHaveBeenCalledTimes(1);

    // Cancel another edit with per-call options via sign-out and verify both
    // TTL and size-cap eviction treat the discarded sender as idle.
    const sender = getReviewConfigSaveSender('00000000-0000-4000-8000-000000000002:github', epoch);
    sender.mutate = vars => {
      mutate(vars);
    };
    mergePendingReviewConfigPatch(
      sender,
      { reviewStyle: 'lenient' },
      {
        callOptions: { onSuccess: discardedSuccess },
      }
    );
    scheduleReviewConfigSend(sender);
    setSignOutActive(true);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    setSignOutActive(false);

    expect(sender.pendingPatch).toBeNull();
    expect(sender.pendingCallOptions).toEqual([]);

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS);
    getReviewConfigSaveSender('00000000-0000-4000-8000-000000000003:github', epoch);
    expect(
      getReviewConfigSaveSender('00000000-0000-4000-8000-000000000002:github', epoch)
    ).not.toBe(sender);
  });

  it('evicts a stale-epoch cancelled sender with per-call options under the size cap', () => {
    const oldEpoch = currentAuthEpoch();
    const cancelled = getReviewConfigSaveSender(
      '00000000-0000-4000-8000-000000000001:github',
      oldEpoch
    );
    mergePendingReviewConfigPatch(
      cancelled,
      { reviewStyle: 'strict' },
      {
        callOptions: { onSuccess: vi.fn<() => void>() },
      }
    );
    scheduleReviewConfigSend(cancelled);

    bumpAuthEpoch();
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(cancelled.pendingPatch).toBeNull();
    expect(cancelled.pendingCallOptions).toEqual([]);

    const newEpoch = currentAuthEpoch();
    for (let index = 0; index < REVIEW_CONFIG_SAVE_SENDERS_MAX; index += 1) {
      vi.advanceTimersByTime(1);
      getReviewConfigSaveSender(`org-cap-${index}:github`, newEpoch);
    }

    expect(reviewConfigSaveSenderCount()).toBe(REVIEW_CONFIG_SAVE_SENDERS_MAX);
    expect(
      getReviewConfigSaveSender('00000000-0000-4000-8000-000000000001:github', newEpoch)
    ).not.toBe(cancelled);
  });
});
