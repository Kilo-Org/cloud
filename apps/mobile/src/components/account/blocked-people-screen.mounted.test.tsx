/* eslint-disable max-lines -- one suite covers both hidden lists, reveal actions, stale notices, and local cache reconciliation against one mocked data layer. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  action,
  BUTTON,
  emitListQueryAction,
  mount,
  resetState,
  startDelayedRead,
  screenState as state,
  texts,
  unmountBlockedPeople,
} from './blocked-people-screen.test-helpers';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act } from '@/test/renderer';

beforeEach(() => {
  resetState();
});

afterEach(() => {
  unmountBlockedPeople();
});

describe('BlockedPeopleScreen', () => {
  it('separates blocked people from muted people', async () => {
    const root = await mount();

    expect(texts(root)).toEqual(
      expect.arrayContaining(['Blocked people', 'Muted people', 'spammer', 'loudmouth'])
    );
  });

  it('unblocks a login directly, without a confirmation', async () => {
    const root = await mount();

    act(() => {
      (action(root, 'Unblock spammer').props.onPress as () => void)();
    });

    expect(state.calls).toEqual([{ name: 'unblock', input: { githubLogin: 'spammer' } }]);
  });

  it('unmutes a login directly', async () => {
    const root = await mount();

    act(() => {
      (action(root, 'Unmute loudmouth').props.onPress as () => void)();
    });

    expect(state.calls).toEqual([{ name: 'unmute', input: { githubLogin: 'loudmouth' } }]);
  });

  it('keeps each list independent while a reveal is in flight', async () => {
    state.pending = 'unblock';
    state.pendingVariables = { githubLogin: 'spammer' };
    const root = await mount();

    expect(action(root, 'Unblock spammer').props.disabled).toBe(true);
    expect(action(root, 'Unmute loudmouth').props.disabled).toBe(false);

    unmountBlockedPeople();

    state.pending = 'unmute';
    state.pendingVariables = { githubLogin: 'loudmouth' };
    const second = await mount();

    expect(action(second, 'Unblock spammer').props.disabled).toBe(false);
    expect(action(second, 'Unmute loudmouth').props.disabled).toBe(true);
  });

  it('ignores a second tap in the same list while the first is pending', async () => {
    state.blockedLogins = ['spammer', 'second-blocked'];
    state.pending = 'unblock';
    state.pendingVariables = { githubLogin: 'spammer' };
    const root = await mount();

    expect(action(root, 'Unblock spammer').props.disabled).toBe(true);
    expect(action(root, 'Unblock second-blocked').props.disabled).toBe(true);
    expect(action(root, 'Unblock second-blocked').props.loading).toBe(false);
    expect(action(root, 'Unmute loudmouth').props.disabled).toBe(false);
  });

  it('shows the server message when a reveal is refused', async () => {
    await mount();
    const input = { githubLogin: 'spammer' };
    const context = await state.mutations.unblock?.onMutate?.(input);

    act(() => {
      state.mutations.unblock?.onError?.(
        new Error('That account is no longer hidden'),
        input,
        context
      );
      state.mutations.unblock?.onSettled?.();
    });

    expect(state.toastError.mock.calls[0]?.[0]).toBe('That account is no longer hidden');
    expect(state.announce).toHaveBeenCalledTimes(1);
    expect(state.announce).toHaveBeenCalledWith('That account is no longer hidden');
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('announces an unmute failure to assistive technologies', async () => {
    await mount();
    const input = { githubLogin: 'loudmouth' };
    const context = await state.mutations.unmute?.onMutate?.(input);

    act(() => {
      state.mutations.unmute?.onError?.(
        new Error('That account is no longer muted'),
        input,
        context
      );
      state.mutations.unmute?.onSettled?.();
    });

    expect(state.toastError.mock.calls[0]?.[0]).toBe('That account is no longer muted');
    expect(state.announce).toHaveBeenCalledTimes(1);
    expect(state.announce).toHaveBeenCalledWith('That account is no longer muted');
  });

  it('has one empty state when nobody is hidden', async () => {
    state.blockedLogins = [];
    state.mutedLogins = [];
    const root = await mount();

    expect(
      root.findAll(node => Object.is(node.type, 'EmptyState')).map(node => node.props.title)
    ).toEqual(['Nobody is hidden']);
    expect(root.findAll(node => Object.is(node.type, BUTTON))).toHaveLength(0);
  });

  it('keeps a full retry state when the lists cannot be read at all', async () => {
    state.hasData = false;
    state.error = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
    expect(texts(root)).not.toContain('spammer');
  });

  it('keeps rows and adds an error notice when a refetch fails with cache', async () => {
    state.error = true;
    const root = await mount();

    expect(texts(root)).toEqual(expect.arrayContaining(['spammer', 'loudmouth']));
    const notices = root.findAll(node => Object.is(node.type, 'QueryError'));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props.onRetry).toBeTypeOf('function');
  });

  it('names the refreshed notice after the failure kind', async () => {
    state.error = true;
    state.connectivity = 'offline';
    const offline = await mount();
    expect(offline.find(node => Object.is(node.type, 'QueryError')).props.variant).toBe('offline');

    state.connectivity = 'online';
    state.errorCode = 'INTERNAL_SERVER_ERROR';
    const failed = await mount();
    expect(failed.find(node => Object.is(node.type, 'QueryError')).props.variant).toBe('server');
  });

  it('keeps the stale notice mounted while its retry runs', async () => {
    // A notice gated on `!isFetching` would unmount on the tap that starts the
    // retry, so the reader saw the notice vanish instead of its spinner.
    state.fetchStatus = 'paused';
    state.connectivity = 'offline';
    const idle = await mount();
    expect(idle.find(node => Object.is(node.type, 'QueryError')).props.isRetrying).toBe(false);

    state.isFetching = true;
    const retrying = await mount();
    const notice = retrying.find(node => Object.is(node.type, 'QueryError'));
    expect(notice.props.isRetrying).toBe(true);
    expect(notice.props.onRetry).toBeTypeOf('function');
  });

  it('keeps the generic pause copy while connectivity is unsettled', async () => {
    state.fetchStatus = 'paused';
    state.connectivity = 'unknown';
    const root = await mount();

    const notice = root.find(node => Object.is(node.type, 'QueryError'));
    expect(notice.props.variant).toBe('neutral');
  });

  it('names the offline pause of a cold first read instead of the skeleton', async () => {
    state.hasData = false;
    state.fetchStatus = 'paused';
    state.connectivity = 'offline';
    const root = await mount();

    const errors = root.findAll(node => Object.is(node.type, 'QueryError'));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('offline');
    expect(errors[0]?.props.onRetry).toBeTypeOf('function');
    expect(root.findAll(node => Object.is(node.type, 'Skeleton'))).toHaveLength(0);
  });

  it('keeps the skeleton for a cold first read while connectivity is unsettled', async () => {
    state.hasData = false;
    state.fetchStatus = 'paused';
    state.connectivity = 'unknown';
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'Skeleton'))).not.toHaveLength(0);
  });

  it('offers pull to refresh wired to the read refetch', async () => {
    await mount();
    expect(state.lastRefreshControl).toBeTruthy();
    const control = state.lastRefreshControl;
    if (!control) {
      throw new Error('refresh control missing');
    }
    expect(control.props.refreshing).toBe(false);
    expect(control.props.onRefresh).toBeTypeOf('function');
    (control.props.onRefresh as () => void)();
    expect(state.refetch).toHaveBeenCalledTimes(1);
    state.isRefetching = true;
    const refreshing = await mount();
    expect(state.lastRefreshControl?.props.refreshing).toBe(true);
    expect(refreshing.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
  });

  it('retries a failed read through hidden.refetch', async () => {
    state.error = true;
    const root = await mount();

    const notice = root.find(node => Object.is(node.type, 'QueryError'));
    act(() => {
      (notice.props.onRetry as () => void)();
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);
  });

  it('filters an unblocked login out of only the cached blocked list', async () => {
    state.queryData = {
      blockedLogins: ['Spammer', 'other'],
      mutedLogins: ['spammer', 'loudmouth'],
    };
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }

    const context = await unblock.onMutate?.({ githubLogin: 'SPAMMER' });
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, { githubLogin: 'SPAMMER' }, context);
      unblock.onSettled?.();
    });

    expect(state.queryData).toEqual({
      blockedLogins: ['other'],
      mutedLogins: ['spammer', 'loudmouth'],
    });
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('filters an unmuted login out of only the cached muted list', async () => {
    state.queryData = {
      blockedLogins: ['loudmouth', 'spammer'],
      mutedLogins: ['LoudMouth', 'other'],
    };
    await mount();
    const unmute = state.mutations.unmute;
    if (!unmute) {
      throw new Error('the unmute mutation was never created');
    }

    const context = await unmute.onMutate?.({ githubLogin: 'loudmouth' });
    expect(state.client.cancelQueries).toHaveBeenCalledWith({ queryKey: [] });
    await act(async () => {
      await unmute.onSuccess?.({ ok: true }, { githubLogin: 'loudmouth' }, context);
      unmute.onSettled?.();
    });

    expect(state.queryData).toEqual({
      blockedLogins: ['loudmouth', 'spammer'],
      mutedLogins: ['other'],
    });
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('leaves an unpopulated cache undefined and an error untouched', async () => {
    await mount();
    const unblock = state.mutations.unblock;
    const unmute = state.mutations.unmute;
    if (!unblock || !unmute) {
      throw new Error('the reveal mutations were never created');
    }

    const context = await unblock.onMutate?.({ githubLogin: 'ghost' });
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, { githubLogin: 'ghost' }, context);
      unblock.onSettled?.();
    });
    expect(state.queryData).toBeUndefined();
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();

    state.queryData = { blockedLogins: ['spammer'], mutedLogins: ['loudmouth'] };
    const unmuteInput = { githubLogin: 'loudmouth' };
    const unmuteContext = await unmute.onMutate?.(unmuteInput);
    act(() => {
      unmute.onError?.(new Error('That account is no longer muted'), unmuteInput, unmuteContext);
      unmute.onSettled?.();
    });
    expect(state.queryData).toEqual({ blockedLogins: ['spammer'], mutedLogins: ['loudmouth'] });
    expect(state.toastError.mock.calls[0]?.[0]).toBe('That account is no longer muted');
    expect(state.announce).toHaveBeenCalledWith('That account is no longer muted');
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('does not update the hidden cache when the account changes', async () => {
    state.queryData = {
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    };
    await mount();
    const unblock = state.mutations.unblock;
    const unmute = state.mutations.unmute;
    if (!unblock || !unmute) {
      throw new Error('the reveal mutations were never created');
    }

    const unblockContext = await unblock.onMutate?.({ githubLogin: 'spammer' });
    bumpAuthEpoch();
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, { githubLogin: 'spammer' }, unblockContext);
      unblock.onSettled?.();
    });
    expect(state.queryData).toEqual({
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    });

    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['LoudMouth', 'other'],
    };
    const unmuteContext = await unmute.onMutate?.({ githubLogin: 'loudmouth' });
    setSignOutActive(true);
    try {
      await act(async () => {
        await unmute.onSuccess?.({ ok: true }, { githubLogin: 'loudmouth' }, unmuteContext);
        unmute.onSettled?.();
      });
      expect(state.queryData).toEqual({
        blockedLogins: ['spammer'],
        mutedLogins: ['LoudMouth', 'other'],
      });
    } finally {
      setSignOutActive(false);
    }
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('cancels a refresh started while unblock is pending before filtering the cache', async () => {
    state.queryData = {
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    };
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }

    const context = await unblock.onMutate?.({ githubLogin: 'spammer' });
    const deliverStaleRead = startDelayedRead({
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    });
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, { githubLogin: 'spammer' }, context);
      unblock.onSettled?.();
    });
    deliverStaleRead();

    expect(state.queryData).toEqual({
      blockedLogins: ['other'],
      mutedLogins: ['loudmouth'],
    });
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('cancels a refresh started while unmute is pending before filtering the cache', async () => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth', 'other'],
    };
    await mount();
    const unmute = state.mutations.unmute;
    if (!unmute) {
      throw new Error('the unmute mutation was never created');
    }

    const context = await unmute.onMutate?.({ githubLogin: 'loudmouth' });
    const deliverStaleRead = startDelayedRead({
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth', 'other'],
    });
    await act(async () => {
      await unmute.onSuccess?.({ ok: true }, { githubLogin: 'loudmouth' }, context);
      unmute.onSettled?.();
    });
    deliverStaleRead();

    expect(state.queryData).toEqual({
      blockedLogins: ['spammer'],
      mutedLogins: ['other'],
    });
    expect(state.client.invalidateQueries).not.toHaveBeenCalled();
  });

  it('refuses to dispatch a reveal after its epoch changes during cancellation', async () => {
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { githubLogin: 'spammer' };
    const pending = unblock.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(unblock.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.unblock).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('refuses to dispatch an unmute after its epoch changes during cancellation', async () => {
    await mount();
    const unmute = state.mutations.unmute;
    if (!unmute) {
      throw new Error('the unmute mutation was never created');
    }
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { githubLogin: 'loudmouth' };
    const pending = unmute.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    expect(context).toBeUndefined();
    await expect(unmute.mutationFn?.(input)).rejects.toThrow();
    expect(state.dispatch.unmute).not.toHaveBeenCalled();
    expect(state.client.setQueryData).not.toHaveBeenCalled();
  });

  it('dispatches a reveal for the current account', async () => {
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }
    const input = { githubLogin: 'spammer' };
    const context = await unblock.onMutate?.(input);
    expect(context).toBeDefined();
    state.dispatch.unblock.mockResolvedValueOnce({ ok: true });

    await expect(unblock.mutationFn?.(input)).resolves.toEqual({ ok: true });
    expect(state.dispatch.unblock).toHaveBeenCalledTimes(1);
  });

  it('ignores a reveal failure whose epoch changed during cancellation', async () => {
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }
    let releaseCancel: () => void = () => undefined;
    state.client.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseCancel = resolve;
        })
    );

    const input = { githubLogin: 'spammer' };
    const pending = unblock.onMutate?.(input);
    bumpAuthEpoch();
    releaseCancel();
    const context = await pending;

    act(() => {
      unblock.onError?.(new Error('stale failure'), input, context);
    });
    expect(state.toastError).not.toHaveBeenCalled();
    expect(state.announce).not.toHaveBeenCalled();
  });

  it('reconciles instead of clearing the stale error notice when unblock succeeds', async () => {
    state.queryData = {
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    };
    state.error = true;
    await mount();
    const unblock = state.mutations.unblock;
    if (!unblock) {
      throw new Error('the unblock mutation was never created');
    }
    const input = { githubLogin: 'spammer' };
    const context = await unblock.onMutate?.(input);
    expect(context?.stale).toBe(true);

    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, input, context);
      unblock.onSettled?.();
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.error).toBe(true);
    expect(state.queryData).toEqual({
      blockedLogins: ['spammer', 'other'],
      mutedLogins: ['loudmouth'],
    });
  });

  it('reconciles instead of clearing the paused notice when unmute succeeds', async () => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth', 'other'],
    };
    state.fetchStatus = 'paused';
    await mount();
    const unmute = state.mutations.unmute;
    if (!unmute) {
      throw new Error('the unmute mutation was never created');
    }
    const input = { githubLogin: 'loudmouth' };
    const context = await unmute.onMutate?.(input);
    expect(context?.stale).toBe(true);
    expect(state.fetchStatus).toBe('idle');

    await act(async () => {
      await unmute.onSuccess?.({ ok: true }, input, context);
      unmute.onSettled?.();
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData).toEqual({
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth', 'other'],
    });
  });

  it.each([
    ['unblock', { githubLogin: 'spammer' }],
    ['unmute', { githubLogin: 'loudmouth' }],
  ] as const)('reconciles a failed %s that cleared a paused list', async (kind, input) => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    };
    state.fetchStatus = 'paused';
    await mount();
    const mutation = state.mutations[kind];
    if (!mutation) {
      throw new Error(`the ${kind} mutation was never created`);
    }

    const revealInput = { githubLogin: input.githubLogin };
    const context = await mutation.onMutate?.(revealInput);
    expect(context?.stale).toBe(true);
    expect(state.fetchStatus).toBe('idle');

    await act(async () => {
      mutation.onError?.(new Error('reveal failed'), revealInput, context);
      mutation.onSettled?.();
      await Promise.resolve();
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledWith({ queryKey: [] });
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.toastError.mock.calls[0]?.[0]).toBe('reveal failed');
    expect(state.announce).toHaveBeenCalledWith('reveal failed');
    expect(state.queryData).toEqual({
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    });
  });

  it('reconciles both reveals when unblock and unmute overlap on a paused list', async () => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    };
    state.fetchStatus = 'paused';
    await mount();
    const unblock = state.mutations.unblock;
    const unmute = state.mutations.unmute;
    if (!unblock || !unmute) {
      throw new Error('the reveal mutations were never created');
    }

    const unblockInput = { githubLogin: 'spammer' };
    const unmuteInput = { githubLogin: 'loudmouth' };
    const unblockContext = await unblock.onMutate?.(unblockInput);
    const unmuteContext = await unmute.onMutate?.(unmuteInput);
    expect(unblockContext?.stale).toBe(true);
    expect(unmuteContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);

    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, unblockInput, unblockContext);
      await unmute.onSuccess?.({ ok: true }, unmuteInput, unmuteContext);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(2);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    expect(state.queryData).toEqual({
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    });
  });

  it('keeps reconciling after an invalidation that settles without a fetch', async () => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    };
    state.fetchStatus = 'paused';
    await mount();
    const unblock = state.mutations.unblock;
    const unmute = state.mutations.unmute;
    if (!unblock || !unmute) {
      throw new Error('the reveal mutations were never created');
    }

    const unblockInput = { githubLogin: 'spammer' };
    const unblockContext = await unblock.onMutate?.(unblockInput);
    expect(unblockContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, unblockInput, unblockContext);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);

    // Invalidation can resolve without a fetch (inactive observer) or settle
    // after cancellation; neither counts as a completed read.
    emitListQueryAction('invalidate');
    emitListQueryAction('fetch');
    const unmuteInput = { githubLogin: 'loudmouth' };
    const unmuteContext = await unmute.onMutate?.(unmuteInput);
    expect(unmuteContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);

    emitListQueryAction('success');
    const freshContext = await unmute.onMutate?.(unmuteInput);
    expect(freshContext?.stale).toBe(false);
  });

  it('stays reconciling while an earlier reveal refetch is still settling', async () => {
    state.queryData = {
      blockedLogins: ['spammer'],
      mutedLogins: ['loudmouth'],
    };
    state.fetchStatus = 'paused';
    await mount();
    const unblock = state.mutations.unblock;
    const unmute = state.mutations.unmute;
    if (!unblock || !unmute) {
      throw new Error('the reveal mutations were never created');
    }
    let finishRefetch: () => void = () => undefined;
    state.client.invalidateQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishRefetch = resolve;
        })
    );

    const unblockInput = { githubLogin: 'spammer' };
    const unblockContext = await unblock.onMutate?.(unblockInput);
    expect(unblockContext?.stale).toBe(true);
    await act(async () => {
      await unblock.onSuccess?.({ ok: true }, unblockInput, unblockContext);
    });
    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(1);

    const unmuteInput = { githubLogin: 'loudmouth' };
    const unmuteContext = await unmute.onMutate?.(unmuteInput);
    expect(unmuteContext?.stale).toBe(true);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);

    await act(async () => {
      await unmute.onSuccess?.({ ok: true }, unmuteInput, unmuteContext);
    });

    expect(state.client.invalidateQueries).toHaveBeenCalledTimes(2);
    expect(state.client.cancelQueries).toHaveBeenCalledTimes(1);
    expect(state.client.setQueryData).not.toHaveBeenCalled();
    finishRefetch();
  });
});
