import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAppLockStatus } from '@/lib/app-lock-state';

import { confirmAppActionStart, waitUntilActiveAndUnlocked } from './confirm-app-action-start';
import {
  answerAppActionStartConfirm,
  cancelPendingAppActionStartConfirms,
  getAppActionStartConfirmRequest,
  requestAppActionStartConfirm,
  setAppActionStartConfirmHostMounted,
  settleAllAppActionStartConfirms,
  startConfirmationCopy,
  subscribeAppActionStartConfirm,
} from './start-confirm';

const mocks = vi.hoisted(() => ({
  addEventListener: vi.fn(),
  state: 'active' as string,
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState(): string {
      return mocks.state;
    },
    addEventListener: mocks.addEventListener,
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  setAppLockStatus('unlocked');
  mocks.state = 'active';
  mocks.addEventListener.mockReturnValue({ remove: vi.fn() });
  setAppActionStartConfirmHostMounted(false);
  settleAllAppActionStartConfirms(false);
});

afterEach(() => {
  vi.useRealTimers();
  setAppLockStatus('preference-loading');
  setAppActionStartConfirmHostMounted(false);
  settleAllAppActionStartConfirms(false);
});

describe('startConfirmationCopy', () => {
  it('shows the whole prompt the run will use', () => {
    const prompt = `${'First sentence. '.repeat(40)}Then the last instruction.`;
    const { message } = startConfirmationCopy({ prompt, repository: 'owner/repo' });
    expect(message).toContain('Then the last instruction.');
    expect(message).toContain(prompt.trim());
    expect(message).not.toContain('…');
  });

  it('collapses whitespace in the prompt for the confirmation body', () => {
    const { message } = startConfirmationCopy({
      prompt: '  fix\n\nthe   build  ',
      repository: 'owner/repo',
    });
    expect(message).toContain('fix the build');
  });

  it('renders repository text in full', () => {
    const repository = `gitlab: group/${'r'.repeat(400)}`;
    const { message } = startConfirmationCopy({ prompt: 'fix the build', repository });
    expect(message).toContain(repository);
  });

  it('names the recent repository when the request names none', () => {
    const { message } = startConfirmationCopy({ prompt: 'fix the build' });
    expect(message).toContain('your most recent repository');
  });

  it('names the continued session', () => {
    const { message } = startConfirmationCopy({
      prompt: 'Review the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });
    expect(message).toContain('owner/repo');
    expect(message).toContain('ses_original');
  });
});

describe('waitUntilActiveAndUnlocked', () => {
  it('does not resolve while the app is locked and resolves once it unlocks', async () => {
    setAppLockStatus('locked');
    const gate = waitUntilActiveAndUnlocked();
    let settled = false;
    void (async () => {
      await gate;
      settled = true;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);
    setAppLockStatus('unlocked');
    await expect(gate).resolves.toBe(true);
  });

  it('waits for a foreground lock transition before deciding the app is actionable', async () => {
    vi.useFakeTimers();
    setAppLockStatus('unlocked');
    mocks.state = 'background';
    const listeners: ((state: string) => void)[] = [];
    mocks.addEventListener.mockImplementation(
      (_event: string, listener: (state: string) => void) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }
    );
    const gate = waitUntilActiveAndUnlocked();
    const settled = vi.fn();
    void (async () => {
      settled(await gate);
    })();
    await Promise.resolve();
    // The listener is notified while the lock still reports unlocked, then the
    // provider's foreground lock lands in the same tick. The gate must not
    // settle synchronously before that update; only the microtask deferral
    // observes the lock instead of acting on the stale status.
    mocks.state = 'active';
    listeners[0]?.('active');
    setAppLockStatus('locked');
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(gate).resolves.toBe(false);
    expect(settled).toHaveBeenCalledWith(false);
  });

  it('refuses without waiting past the bound when the app stays locked', async () => {
    vi.useFakeTimers();
    setAppLockStatus('locked');
    const gate = waitUntilActiveAndUnlocked();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(gate).resolves.toBe(false);
  });

  it('shows no gate resolution until a backgrounded app reaches an activity', async () => {
    mocks.state = 'background';
    const listeners: ((state: string) => void)[] = [];
    mocks.addEventListener.mockImplementation(
      (_event: string, listener: (state: string) => void) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }
    );
    const gate = waitUntilActiveAndUnlocked();
    let settled = false;
    void (async () => {
      await gate;
      settled = true;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);

    mocks.state = 'active';
    listeners[0]?.('active');
    await expect(gate).resolves.toBe(true);
  });

  it('refuses when the app never reaches an activity', async () => {
    vi.useFakeTimers();
    mocks.state = 'background';
    const remove = vi.fn();
    mocks.addEventListener.mockReturnValue({ remove });

    const gate = waitUntilActiveAndUnlocked();
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(gate).resolves.toBe(false);
    expect(remove).toHaveBeenCalled();
  });
});

describe('confirmAppActionStart', () => {
  it('refuses without a mounted confirmation surface', async () => {
    await expect(confirmAppActionStart({ prompt: 'fix the build' })).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });

  it('registers the waiting answer before publishing the request', async () => {
    setAppActionStartConfirmHostMounted(true);
    const seen: number[] = [];
    const unsubscribe = subscribeAppActionStartConfirm(() => {
      const request = getAppActionStartConfirmRequest();
      if (request !== undefined) {
        seen.push(request.id);
        answerAppActionStartConfirm(request.id, true);
      }
    });
    try {
      await expect(confirmAppActionStart({ prompt: 'fix the build' })).resolves.toBe(true);
      expect(seen).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it('answers only the confirmation whose id was reported', async () => {
    setAppActionStartConfirmHostMounted(true);
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    const firstId = requestAppActionStartConfirm({ prompt: 'first request' }, first.resolve);
    const secondId = requestAppActionStartConfirm({ prompt: 'second request' }, second.resolve);
    if (firstId === null || secondId === null) {
      throw new Error('the confirmations were not published');
    }

    answerAppActionStartConfirm(secondId, true);
    await expect(second.promise).resolves.toBe(true);
    expect(getAppActionStartConfirmRequest()?.id).toBe(firstId);

    answerAppActionStartConfirm(firstId, false);
    await expect(first.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });

  it('notifies subscribers when a dismissed request is removed', () => {
    setAppActionStartConfirmHostMounted(true);
    const answer = Promise.withResolvers<boolean>();
    const id = requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    if (id === null) {
      throw new Error('the confirmation was not published');
    }
    cancelPendingAppActionStartConfirms();
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeAppActionStartConfirm(listener);
    try {
      answerAppActionStartConfirm(id, false);
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('notifies subscribers when every pending confirmation settles', () => {
    setAppActionStartConfirmHostMounted(true);
    const answer = Promise.withResolvers<boolean>();
    requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeAppActionStartConfirm(listener);
    try {
      settleAllAppActionStartConfirms(false);
      expect(listener).toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('refuses when the app locks between the activation gate and the confirmation opening', async () => {
    setAppActionStartConfirmHostMounted(true);
    const pending = confirmAppActionStart({ prompt: 'fix the build' });
    setAppLockStatus('locked');

    await Promise.resolve();
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    await expect(pending).resolves.toBe(false);
  });

  it('refuses when the app leaves the foreground between the activation gate and the confirmation opening', async () => {
    setAppActionStartConfirmHostMounted(true);
    const pending = confirmAppActionStart({ prompt: 'fix the build' });
    mocks.state = 'background';

    await Promise.resolve();
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    await expect(pending).resolves.toBe(false);
  });

  it('publishes the request to the mounted host and resolves its answer', async () => {
    setAppActionStartConfirmHostMounted(true);
    const pending = confirmAppActionStart({
      prompt: 'fix the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });
    await vi.waitFor(() => {
      expect(getAppActionStartConfirmRequest()).toBeDefined();
    });
    const request = getAppActionStartConfirmRequest();
    if (request === undefined) {
      throw new Error('the confirmation request was not published');
    }
    expect(request.input).toEqual({
      prompt: 'fix the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });
    answerAppActionStartConfirm(request.id, true);
    await expect(pending).resolves.toBe(true);
  });

  it('resolves false when the mounted host reports cancellation', async () => {
    setAppActionStartConfirmHostMounted(true);
    const pending = confirmAppActionStart({ prompt: 'fix the build' });
    await vi.waitFor(() => {
      expect(getAppActionStartConfirmRequest()).toBeDefined();
    });
    const request = getAppActionStartConfirmRequest();
    if (request === undefined) {
      throw new Error('the confirmation request was not published');
    }
    answerAppActionStartConfirm(request.id, false);
    await expect(pending).resolves.toBe(false);
  });

  it('resolves false when Continue arrives after the app locks before the host dismisses', async () => {
    setAppActionStartConfirmHostMounted(true);
    const pending = confirmAppActionStart({ prompt: 'fix the build' });
    await vi.waitFor(() => {
      expect(getAppActionStartConfirmRequest()).toBeDefined();
    });
    const request = getAppActionStartConfirmRequest();
    if (request === undefined) {
      throw new Error('the confirmation request was not published');
    }
    setAppLockStatus('locked');
    answerAppActionStartConfirm(request.id, true);
    await expect(pending).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });
});
