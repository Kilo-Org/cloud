/* eslint-disable max-lines -- the coalesced sender state machine suite covers burst ordering, rollback, callbacks, and eviction together */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type ReviewConfigData } from '@/lib/code-reviewer-config';
import { defaultCouncilConfig } from '@/lib/code-reviewer-council';

import {
  clearCouncilSaveSenders,
  type CouncilSaveVars,
  getCouncilSaveSender,
  scheduleCouncilSend,
} from './council-save-senders';
import {
  clearRepoSelectionSenders,
  getRepoSelectionSender,
  type RepoSelectionSaveVars,
  scheduleSend,
} from './repo-selection-senders';
import {
  claimReviewConfigSettle,
  clearReviewConfigSaveSenders,
  coalesce,
  flushPendingReviewConfigSave,
  getReviewConfigSaveDispatchMeta,
  getReviewConfigSaveSender,
  hasPendingReviewConfigSave,
  mergePendingReviewConfigPatch,
  releaseReviewConfigSave,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
  REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS,
  REVIEW_CONFIG_SAVE_SENDERS_MAX,
  reviewConfigSaveSenderCount,
  type ReviewConfigSaveVars,
  scheduleReviewConfigSend,
  subscribeReviewConfigSaveState,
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
    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    const mutateAsync = vi.fn<(vars: ReviewConfigSaveVars) => Promise<{ success: true }>>(vars => {
      const callOptions = getReviewConfigSaveDispatchMeta(vars.patch)?.callOptions as unknown as
        | { onSuccess?: () => void; onSettled?: () => void }
        | undefined;
      callOptions?.onSuccess?.();
      callOptions?.onSettled?.();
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
    const capSenders: ReturnType<typeof getReviewConfigSaveSender>[] = [];
    for (let index = 0; index < REVIEW_CONFIG_SAVE_SENDERS_MAX; index += 1) {
      vi.advanceTimersByTime(1);
      capSenders.push(getReviewConfigSaveSender(`org-cap-${index}:github`, newEpoch));
    }

    expect(reviewConfigSaveSenderCount()).toBe(REVIEW_CONFIG_SAVE_SENDERS_MAX);
    // The stale-epoch cancelled sender was pruned as idle; if it had stayed
    // non-idle, the oldest fresh sender would have been evicted instead.
    const oldestCap = capSenders[0];
    if (oldestCap === undefined) {
      throw new Error('expected the oldest capped sender');
    }
    expect(getReviewConfigSaveSender('org-cap-0:github', newEpoch)).toBe(oldestCap);
  });

  it('rolls back a pending optimistic edit when a transient sign-out cancels its debounce', () => {
    const epoch = currentAuthEpoch();
    const queryClient = new QueryClient();
    const queryKey = ['reviewConfig', '00000000-0000-4000-8000-000000000001'];
    queryClient.setQueryData(
      queryKey,
      configWith({ reviewStyle: 'balanced', gateThreshold: 'warning' })
    );
    const mutate = vi.fn<(vars: ReviewConfigSaveVars) => void>();
    const mutateAsync = vi.fn<(vars: ReviewConfigSaveVars) => Promise<{ success: true }>>(() =>
      Promise.resolve({ success: true })
    );
    const coalescer = coalesce({
      senderKey: '00000000-0000-4000-8000-000000000001:github',
      epoch,
      queryKey,
      queryClient,
      mutation: { mutate, mutateAsync },
    });

    coalescer.mutate({ reviewStyle: 'strict' });
    expect(queryClient.getQueryData<ReviewConfigData>(queryKey)?.reviewStyle).toBe('strict');

    // A sign-out attempt fails before its epoch bump, so the restored session
    // must not keep the optimistic value that was never sent.
    setSignOutActive(true);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    setSignOutActive(false);

    expect(mutate).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<ReviewConfigData>(queryKey)?.reviewStyle).toBe('balanced');
  });

  it('claims one settle transition per burst and re-arms after a new write', () => {
    const epoch = currentAuthEpoch();
    const sender = getReviewConfigSaveSender('org-settle:github', epoch);
    expect(claimReviewConfigSettle(sender.key)).toBe(true);
    expect(claimReviewConfigSettle(sender.key)).toBe(false);

    mergePendingReviewConfigPatch(sender, { reviewStyle: 'strict' });
    expect(claimReviewConfigSettle(sender.key)).toBe(false);

    sender.mutate = vars => {
      const meta = getReviewConfigSaveDispatchMeta(vars.patch);
      if (meta !== null) {
        releaseReviewConfigSave(meta, 'success');
      }
    };
    scheduleReviewConfigSend(sender);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(claimReviewConfigSettle(sender.key)).toBe(true);
    expect(claimReviewConfigSettle(sender.key)).toBe(false);
  });

  it('flushes pending repository-selection and council writes for the same key', async () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000010:github';

    const repoGate = Promise.withResolvers<undefined>();
    const repoMutate = vi.fn<(vars: RepoSelectionSaveVars) => void>();
    const repoAsync = vi.fn<(vars: RepoSelectionSaveVars) => Promise<void>>(async () => {
      await repoGate.promise;
    });
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    repo.mutate = repoMutate;
    repo.mutateAsync = repoAsync;
    scheduleSend(repo);

    const council = defaultCouncilConfig();
    const councilGate = Promise.withResolvers<undefined>();
    const councilMutate = vi.fn<(vars: CouncilSaveVars) => void>();
    const councilAsync = vi.fn<(vars: CouncilSaveVars) => Promise<void>>(async () => {
      await councilGate.promise;
    });
    const councilSender = getCouncilSaveSender(key, epoch);
    councilSender.serverState = {
      council,
      storedCouncil: council,
      councilEnabledRepositoryIds: [],
    };
    councilSender.pendingState = { council, councilEnabledRepositoryIds: [1] };
    councilSender.mutate = councilMutate;
    councilSender.mutateAsync = councilAsync;
    scheduleCouncilSend(councilSender);

    expect(hasPendingReviewConfigSave(key, epoch)).toBe(true);
    expect(repo.timer).not.toBeNull();
    expect(councilSender.timer).not.toBeNull();

    let flushSettled = false;
    const flushed = flushPendingReviewConfigSave(key, epoch);
    if (flushed === null) {
      throw new Error('expected the flush to be pending');
    }
    const flushWatcher = (async () => {
      await flushed;
      flushSettled = true;
    })();
    expect(repo.timer).toBeNull();
    expect(councilSender.timer).toBeNull();

    expect(repoAsync).toHaveBeenCalledTimes(1);
    expect(repoAsync.mock.calls[0]?.[0]).toEqual({
      add: [1],
      remove: [],
      optimisticSelection: [1],
      authEpoch: epoch,
    });
    expect(councilAsync).toHaveBeenCalledTimes(1);
    expect(councilAsync.mock.calls[0]?.[0]?.patch).toEqual({
      councilEnabledRepositoryIds: [1],
    });
    await Promise.resolve();
    expect(flushSettled).toBe(false);

    repoGate.resolve(undefined);
    councilGate.resolve(undefined);
    await flushWatcher;
    expect(flushSettled).toBe(true);

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(repoMutate).not.toHaveBeenCalled();
    expect(councilMutate).not.toHaveBeenCalled();
    expect(repoAsync).toHaveBeenCalledTimes(1);
    expect(councilAsync).toHaveBeenCalledTimes(1);
  });

  it('does not resend a repository selection that is already in flight', async () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000012:github';
    const gate = Promise.withResolvers<undefined>();
    const repoAsync = vi.fn<(vars: RepoSelectionSaveVars) => Promise<void>>(async () => {
      await gate.promise;
    });
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    repo.mutateAsync = repoAsync;
    scheduleSend(repo);

    const first = flushPendingReviewConfigSave(key, epoch);
    expect(repoAsync).toHaveBeenCalledTimes(1);
    expect(flushPendingReviewConfigSave(key, epoch)).toBeNull();
    expect(repoAsync).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await first;
    expect(repoAsync).toHaveBeenCalledTimes(1);
  });

  it('clears auxiliary pending state when flushing under an inactive epoch', () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000013:github';
    const repoMutate = vi.fn<(vars: RepoSelectionSaveVars) => void>();
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    repo.mutate = repoMutate;
    scheduleSend(repo);

    const council = defaultCouncilConfig();
    const councilMutate = vi.fn<(vars: CouncilSaveVars) => void>();
    const councilSender = getCouncilSaveSender(key, epoch);
    councilSender.serverState = {
      council,
      storedCouncil: council,
      councilEnabledRepositoryIds: [],
    };
    councilSender.pendingState = { council, councilEnabledRepositoryIds: [1] };
    councilSender.mutate = councilMutate;
    scheduleCouncilSend(councilSender);

    setSignOutActive(true);
    expect(flushPendingReviewConfigSave(key, epoch)).toBeNull();
    expect(hasPendingReviewConfigSave(key, epoch)).toBe(false);
    expect(repo.pendingSelection).toBeNull();
    expect(repo.inFlight).toEqual([]);
    expect(councilSender.pendingState).toBeNull();
    expect(councilSender.inFlight).toEqual([]);

    setSignOutActive(false);
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(repoMutate).not.toHaveBeenCalled();
    expect(councilMutate).not.toHaveBeenCalled();
  });

  it('notifies save-state subscribers when an auxiliary intent clears on debounce', () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000014:github';
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    scheduleSend(repo);
    const observedPending: boolean[] = [];
    const listener = vi.fn<() => void>(() => {
      observedPending.push(hasPendingReviewConfigSave(key, epoch));
    });
    const unsubscribe = subscribeReviewConfigSaveState(listener);
    try {
      repo.pendingSelection = [];
      vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
      expect(repo.pendingSelection).toBeNull();
      expect(hasPendingReviewConfigSave(key, epoch)).toBe(false);
      expect(observedPending.length).toBeGreaterThan(0);
      expect(observedPending.at(-1)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('kind-specific clear helpers leave the main and other auxiliary senders intact', () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000015:github';
    const main = getReviewConfigSaveSender(key, epoch);
    mergePendingReviewConfigPatch(main, { reviewStyle: 'strict' });
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    const council = defaultCouncilConfig();
    const councilSender = getCouncilSaveSender(key, epoch);
    councilSender.serverState = {
      council,
      storedCouncil: council,
      councilEnabledRepositoryIds: [],
    };
    councilSender.pendingState = { council, councilEnabledRepositoryIds: [1] };

    clearRepoSelectionSenders();
    expect(repo.pendingSelection).toBeNull();
    expect(main.pendingPatch).toEqual({ reviewStyle: 'strict' });
    expect(councilSender.pendingState).not.toBeNull();

    clearCouncilSaveSenders();
    expect(councilSender.pendingState).toBeNull();
    expect(main.pendingPatch).toEqual({ reviewStyle: 'strict' });
  });

  it('clears pending repository-selection and council timers with the shared registry', () => {
    const epoch = currentAuthEpoch();
    const key = '00000000-0000-4000-8000-000000000011:github';

    const repoMutate = vi.fn<(vars: RepoSelectionSaveVars) => void>();
    const repo = getRepoSelectionSender(key, epoch);
    repo.serverSelection = [];
    repo.pendingSelection = [1];
    repo.mutate = repoMutate;
    scheduleSend(repo);

    const councilMutate = vi.fn<(vars: CouncilSaveVars) => void>();
    const council = defaultCouncilConfig();
    const councilSender = getCouncilSaveSender(key, epoch);
    councilSender.serverState = {
      council,
      storedCouncil: council,
      councilEnabledRepositoryIds: [],
    };
    councilSender.pendingState = { council, councilEnabledRepositoryIds: [1] };
    councilSender.mutate = councilMutate;
    scheduleCouncilSend(councilSender);

    clearReviewConfigSaveSenders();
    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(reviewConfigSaveSenderCount()).toBe(0);
    expect(repoMutate).not.toHaveBeenCalled();
    expect(councilMutate).not.toHaveBeenCalled();
  });
});
