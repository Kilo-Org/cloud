import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAppLockStatus } from '@/lib/app-lock-state';

import { confirmAppActionStart } from './confirm-app-action-start';

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  addEventListener: vi.fn(),
  state: 'active' as string,
}));

vi.mock('react-native', () => ({
  Alert: { alert: mocks.alert },
  AppState: {
    get currentState(): string {
      return mocks.state;
    },
    addEventListener: mocks.addEventListener,
  },
}));

type AlertButton = { text: string; onPress: () => void };

/** The alert the confirmation opened, after the activation gate lets it. */
async function openedAlert(): Promise<{ message: string; buttons: AlertButton[] }> {
  await vi.waitFor(() => {
    expect(mocks.alert).toHaveBeenCalled();
  });
  const call = mocks.alert.mock.calls.at(0);
  if (call === undefined) {
    throw new Error('the confirmation did not open an alert');
  }
  return { message: String(call[1]), buttons: call[2] as AlertButton[] };
}

beforeEach(() => {
  vi.resetAllMocks();
  setAppLockStatus('unlocked');
  mocks.state = 'active';
  mocks.addEventListener.mockReturnValue({ remove: vi.fn() });
});

afterEach(() => {
  vi.useRealTimers();
  setAppLockStatus('preference-loading');
});

describe('confirmAppActionStart', () => {
  it('shows the whole prompt the run will use', async () => {
    const prompt = `${'First sentence. '.repeat(40)}Then the last instruction.`;
    void confirmAppActionStart({ prompt, repository: 'owner/repo' });
    const { message } = await openedAlert();
    expect(message).toContain('Then the last instruction.');
    expect(message).toContain(prompt.trim());
    expect(message).not.toContain('…');
  });

  it('collapses whitespace in the prompt for the one-line alert', async () => {
    void confirmAppActionStart({ prompt: '  fix\n\nthe   build  ', repository: 'owner/repo' });
    const { message } = await openedAlert();
    expect(message).toContain('fix the build');
  });

  it('renders repository text in full', async () => {
    const repository = `gitlab: group/${'r'.repeat(400)}`;
    void confirmAppActionStart({ prompt: 'fix the build', repository });
    const { message } = await openedAlert();
    expect(message).toContain(repository);
  });

  it('names the recent repository when the request names none', async () => {
    void confirmAppActionStart({ prompt: 'fix the build' });
    const { message } = await openedAlert();
    expect(message).toContain('your most recent repository');
  });

  it('names the continued session', async () => {
    void confirmAppActionStart({
      prompt: 'Review the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });
    const { message } = await openedAlert();
    expect(message).toContain('owner/repo');
    expect(message).toContain('ses_original');
  });

  it('does not show the alert while the app is locked and waits for the unlock', async () => {
    setAppLockStatus('locked');
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();
    expect(mocks.alert).not.toHaveBeenCalled();
    setAppLockStatus('unlocked');
    const { buttons } = await openedAlert();
    buttons[1]?.onPress();
    await expect(answer).resolves.toBe(true);
  });

  it('resolves false when Continue is pressed after the app re-locks', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();
    setAppLockStatus('locked');
    buttons[1]?.onPress();
    await expect(answer).resolves.toBe(false);
  });

  it('refuses without an alert when the app stays locked past the bound', async () => {
    vi.useFakeTimers();
    setAppLockStatus('locked');
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer).resolves.toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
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
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();
    // The listener is notified while the lock still reports unlocked, then the
    // provider's foreground lock lands in the same tick. Only the microtask
    // deferral sees the lock instead of acting on the stale status.
    mocks.state = 'active';
    listeners[0]?.('active');
    setAppLockStatus('locked');
    await Promise.resolve();
    expect(mocks.alert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer).resolves.toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('does not show the alert when the app re-locks after becoming actionable', async () => {
    vi.useFakeTimers();
    setAppLockStatus('locked');
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();
    setAppLockStatus('unlocked');
    setAppLockStatus('locked');
    await Promise.resolve();
    expect(mocks.alert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer).resolves.toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('resolves false when the person cancels', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();
    buttons[0]?.onPress();
    await expect(answer).resolves.toBe(false);
  });
  it('resolves false when the confirmation is dismissed', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await openedAlert();
    const call = mocks.alert.mock.calls.at(0);
    const options = call?.[3] as { onDismiss: () => void } | undefined;
    expect(options?.onDismiss).toBeTypeOf('function');
    options?.onDismiss();
    await expect(answer).resolves.toBe(false);
  });

  it('resolves true when the person continues', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();
    buttons[1]?.onPress();
    await expect(answer).resolves.toBe(true);
  });

  it('shows no alert until a backgrounded app reaches an activity', async () => {
    mocks.state = 'background';
    const listeners: ((state: string) => void)[] = [];
    mocks.addEventListener.mockImplementation(
      (_event: string, listener: (state: string) => void) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }
    );

    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();
    expect(mocks.alert).not.toHaveBeenCalled();

    mocks.state = 'active';
    listeners[0]?.('active');
    const { buttons } = await openedAlert();
    buttons[0]?.onPress();
    await expect(answer).resolves.toBe(false);
  });

  it('refuses without an alert when the app never reaches an activity', async () => {
    vi.useFakeTimers();
    mocks.state = 'background';
    const remove = vi.fn();
    mocks.addEventListener.mockReturnValue({ remove });

    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(answer).resolves.toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
  });
});
