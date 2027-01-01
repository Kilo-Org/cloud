import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAppLockStatus } from '@/lib/app-lock-state';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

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
  mocks.state = 'active';
  setAppLockStatus('unlocked');
  setSignOutActive(false);
  mocks.addEventListener.mockReturnValue({ remove: vi.fn() });
});

afterEach(() => {
  vi.useRealTimers();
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

  it('preserves newlines, blank lines, and internal spacing in the prompt', async () => {
    void confirmAppActionStart({ prompt: '  fix\n\nthe   build  ', repository: 'owner/repo' });
    const { message } = await openedAlert();
    expect(message).toContain('fix\n\nthe   build');
  });

  it('normalizes line separators to newlines without collapsing lines', async () => {
    const prompt = 'first\r\nsecond\rthird\ffourth\vfifth\u2028sixth\u2029seventh';
    void confirmAppActionStart({ prompt, repository: 'owner/repo' });
    const { message } = await openedAlert();
    expect(message).toContain('first\nsecond\nthird\nfourth\nfifth\nsixth\nseventh');
  });

  it('keeps multi-line command-like prompts on separate lines', async () => {
    const prompt = 'Run the setup\nnpm install\nnpm run build';
    void confirmAppActionStart({ prompt, repository: 'owner/repo' });
    const { message } = await openedAlert();
    expect(message).toContain('Run the setup\nnpm install\nnpm run build');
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

  it.each(['locked', 'preference-loading'] as const)(
    'refuses without showing the prompt while the app stays %s',
    async status => {
      vi.useFakeTimers();
      setAppLockStatus(status);

      const answer = confirmAppActionStart({ prompt: 'fix the build' });
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(answer).resolves.toBe(false);
      expect(mocks.alert).not.toHaveBeenCalled();
    }
  );

  it('asks once the person unlocks the app', async () => {
    setAppLockStatus('locked');
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();
    expect(mocks.alert).not.toHaveBeenCalled();

    setAppLockStatus('unlocked');
    const { buttons } = await openedAlert();
    buttons[1]?.onPress();
    await expect(answer).resolves.toBe(true);
  });

  it('refuses without an alert while sign-out is active', async () => {
    setSignOutActive(true);

    await expect(confirmAppActionStart({ prompt: 'fix the build' })).resolves.toBe(false);

    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('refuses without an alert when sign-out starts while waiting for the app to unlock', async () => {
    setAppLockStatus('locked');
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await Promise.resolve();

    setSignOutActive(true);
    setAppLockStatus('unlocked');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mocks.alert).not.toHaveBeenCalled();
    await expect(answer).resolves.toBe(false);
  });

  it('refuses without an alert when the account changes while waiting for activity', async () => {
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

    bumpAuthEpoch();
    listeners[0]?.('active');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(mocks.alert).not.toHaveBeenCalled();
    await expect(answer).resolves.toBe(false);
  });

  it('refuses a Continue answer given after sign-out', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();

    setSignOutActive(true);
    buttons[1]?.onPress();

    await expect(answer).resolves.toBe(false);
  });

  it('refuses a Continue answer given after an account switch', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();

    bumpAuthEpoch();
    buttons[1]?.onPress();

    await expect(answer).resolves.toBe(false);
  });

  it('refuses a confirmation given after the app locked again', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { buttons } = await openedAlert();

    setAppLockStatus('locked');
    buttons[1]?.onPress();

    await expect(answer).resolves.toBe(false);
  });
});
