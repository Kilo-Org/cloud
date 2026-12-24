import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAppLockSnapshot } from '@/lib/app-lock-state';

import {
  answerAppActionConfirm,
  confirmAppActionStart,
  forgetAppActionConfirm,
  getAppActionConfirmRequest,
  settleAllAppActionConfirms,
} from './confirm-app-action-start';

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

/** The confirmation the store asked the host to draw, once it is published. */
async function openedConfirmation() {
  await vi.waitFor(() => {
    expect(getAppActionConfirmRequest()).toBeDefined();
  });
  const request = getAppActionConfirmRequest();
  if (request === undefined) {
    throw new Error('the confirmation did not open');
  }
  return request;
}

beforeEach(() => {
  settleAllAppActionConfirms(false);
  vi.resetAllMocks();
  mocks.state = 'active';
  setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: null });
  mocks.addEventListener.mockReturnValue({ remove: vi.fn() });
});

afterEach(() => {
  settleAllAppActionConfirms(false);
  vi.useRealTimers();
});

describe('confirmAppActionStart', () => {
  it('shows the whole prompt the run will use', async () => {
    const prompt = `${'First sentence. '.repeat(40)}Then the last instruction.`;
    void confirmAppActionStart({ prompt, repository: 'owner/repo' });
    const { message } = await openedConfirmation();
    expect(message).toContain('Then the last instruction.');
    expect(message).toContain(prompt.trim());
    expect(message).not.toContain('…');
  });

  it('collapses whitespace in the prompt for the one-line confirmation', async () => {
    void confirmAppActionStart({ prompt: '  fix\n\nthe   build  ', repository: 'owner/repo' });
    const { message } = await openedConfirmation();
    expect(message).toContain('fix the build');
  });

  it('renders repository text in full', async () => {
    const repository = `gitlab: group/${'r'.repeat(400)}`;
    void confirmAppActionStart({ prompt: 'fix the build', repository });
    const { message } = await openedConfirmation();
    expect(message).toContain(repository);
  });

  it('names the recent repository when the request names none', async () => {
    void confirmAppActionStart({ prompt: 'fix the build' });
    const { message } = await openedConfirmation();
    expect(message).toContain('your most recent repository');
  });

  it('names the continued session', async () => {
    void confirmAppActionStart({
      prompt: 'Review the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });
    const { message } = await openedConfirmation();
    expect(message).toContain('owner/repo');
    expect(message).toContain('ses_original');
  });

  it('resolves false when the person cancels', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { id } = await openedConfirmation();
    answerAppActionConfirm(id, false);
    await expect(answer).resolves.toBe(false);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });

  it('resolves false when the confirmation is dismissed', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { id } = await openedConfirmation();
    answerAppActionConfirm(id, false);
    await expect(answer).resolves.toBe(false);
  });

  it('refuses without a confirmation when the app lock is engaged on return', async () => {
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
    setAppLockSnapshot({ status: 'locked', unlockOutcome: null });
    listeners[0]?.('active');
    await expect(answer).resolves.toBe(false);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });

  it('resolves true when the person continues', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    const { id } = await openedConfirmation();
    answerAppActionConfirm(id, true);
    await expect(answer).resolves.toBe(true);
  });

  it('withdraws the confirmation when the app lock engages while it is open', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build', repository: 'owner/repo' });
    const { id } = await openedConfirmation();
    setAppLockSnapshot({ status: 'locked', unlockOutcome: null });
    await expect(answer).resolves.toBe(false);
    // The drawn request stays until its sheet reports the dismissal, marked so
    // the host can clear its copy and dismiss it.
    expect(getAppActionConfirmRequest()).toMatchObject({ id, dismissed: true });
    // A late press from the dismissing sheet cannot answer a dismissed request.
    answerAppActionConfirm(id, true);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });

  it('resolves false when the background deadline passes while the confirmation is open', async () => {
    const answer = confirmAppActionStart({ prompt: 'fix the build', repository: 'owner/repo' });
    const { id } = await openedConfirmation();
    vi.useFakeTimers();
    setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(answer).resolves.toBe(false);
    expect(getAppActionConfirmRequest()).toMatchObject({ id, dismissed: true });
    forgetAppActionConfirm(id);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });

  it('waits for a backgrounded app to reach an activity before asking', async () => {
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
    expect(getAppActionConfirmRequest()).toBeUndefined();

    listeners[0]?.('active');
    const { id } = await openedConfirmation();
    answerAppActionConfirm(id, false);
    await expect(answer).resolves.toBe(false);
  });

  it('refuses without a confirmation when the app never reaches an activity', async () => {
    vi.useFakeTimers();
    mocks.state = 'background';
    const remove = vi.fn();
    mocks.addEventListener.mockReturnValue({ remove });

    const answer = confirmAppActionStart({ prompt: 'fix the build' });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(answer).resolves.toBe(false);
    expect(getAppActionConfirmRequest()).toBeUndefined();
    expect(remove).toHaveBeenCalled();
  });

  it('queues a second confirmation behind the one being shown', async () => {
    const first = confirmAppActionStart({ prompt: 'first run' });
    const second = confirmAppActionStart({ prompt: 'second run' });
    const head = await openedConfirmation();
    expect(head.message).toContain('first run');

    answerAppActionConfirm(head.id, true);
    await expect(first).resolves.toBe(true);
    const next = await openedConfirmation();
    expect(next.message).toContain('second run');
    answerAppActionConfirm(next.id, false);
    await expect(second).resolves.toBe(false);
  });
});
