import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import type * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { userMessage } from './message-bubble-test-utils';
import { RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';

const setStringAsync = vi.fn();
const notificationAsync = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const announceForAccessibility = vi.fn();
const showActionSheetWithOptions = vi.fn();

vi.mock('react', async importOriginal => ({
  ...(await importOriginal<typeof React>()),
  useCallback: <T>(fn: T) => fn,
}));
vi.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => setStringAsync(...args),
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: (...args: unknown[]) => notificationAsync(...args),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('sonner-native', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  ActionSheetIOS: {
    showActionSheetWithOptions: (...args: unknown[]) => showActionSheetWithOptions(...args),
  },
  AccessibilityInfo: {
    announceForAccessibility: (...args: unknown[]) => announceForAccessibility(...args),
    sendAccessibilityEvent: vi.fn(),
  },
}));

describe('performCopy', () => {
  beforeEach(() => {
    setStringAsync.mockReset();
    notificationAsync.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
    announceForAccessibility.mockReset();
    showActionSheetWithOptions.mockReset();
  });

  it('writes to the clipboard, fires success haptic, and toasts success', async () => {
    setStringAsync.mockResolvedValue(undefined);
    const { performCopy } = await import('./use-message-copy');
    await performCopy('hello');
    expect(setStringAsync).toHaveBeenCalledWith('hello');
    expect(notificationAsync).toHaveBeenCalledWith('success');
    // Longer than the default: on Android the system clipboard preview covers
    // the toast for its full default life (see COPY_TOAST_DURATION_MS).
    expect(toastSuccess).toHaveBeenCalledWith('Copied to clipboard', {
      duration: expect.any(Number),
    });
    expect(toastError).not.toHaveBeenCalled();
    expect(announceForAccessibility).toHaveBeenCalledWith('Copied to clipboard');
  });

  it('toasts an error on clipboard failure and does not throw (sheet stays open)', async () => {
    setStringAsync.mockRejectedValue(new Error('denied'));
    const { performCopy } = await import('./use-message-copy');
    await expect(performCopy('hello')).resolves.toBeUndefined();
    expect(toastError).toHaveBeenCalledWith('Could not copy to clipboard', undefined);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(notificationAsync).not.toHaveBeenCalled();
    expect(announceForAccessibility).toHaveBeenCalledWith('Could not copy to clipboard');
  });
});

function continuationMessage(
  id: string,
  options: { syntheticPart: boolean; syntheticInfo?: boolean }
): StoredMessage {
  const message = userMessage(id);
  const part = {
    id: `${id}-text`,
    sessionID: 'ses_1',
    messageID: id,
    type: 'text' as const,
    text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
    ...(options.syntheticPart ? { synthetic: true } : {}),
  };
  message.parts = [part] as StoredMessage['parts'];
  if (options.syntheticInfo === true && message.info.role === 'user') {
    message.info.synthetic = true;
  }
  return message;
}

describe('useMessageCopy runtime continuations', () => {
  beforeEach(() => {
    setStringAsync.mockReset();
    notificationAsync.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
    showActionSheetWithOptions.mockReset();
  });

  it('copies a typed prompt matching the continuation wording', async () => {
    setStringAsync.mockResolvedValue(undefined);
    const { useMessageCopy } = await import('./use-message-copy');
    await useMessageCopy().copyMessage(continuationMessage('typed', { syntheticPart: false }));
    expect(setStringAsync).toHaveBeenCalledWith(RUNTIME_CONTINUATION_PROMPTS.interrupted);
  });

  it('copies an unconfirmed optimistic row carrying the continuation wording', async () => {
    setStringAsync.mockResolvedValue(undefined);
    const { useMessageCopy } = await import('./use-message-copy');
    await useMessageCopy().copyMessage(
      continuationMessage('optimistic', { syntheticPart: true, syntheticInfo: true })
    );
    expect(setStringAsync).toHaveBeenCalledWith(RUNTIME_CONTINUATION_PROMPTS.interrupted);
  });

  it('returns early for a confirmed synthetic runtime continuation', async () => {
    setStringAsync.mockResolvedValue(undefined);
    const { useMessageCopy } = await import('./use-message-copy');
    await useMessageCopy().copyMessage(continuationMessage('confirmed', { syntheticPart: true }));
    expect(setStringAsync).not.toHaveBeenCalled();
    expect(showActionSheetWithOptions).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('copies a queued row carrying the continuation wording', async () => {
    setStringAsync.mockResolvedValue(undefined);
    const { useMessageCopy } = await import('./use-message-copy');
    await useMessageCopy({ status: 'queued' }).copyMessage(
      continuationMessage('queued', { syntheticPart: true })
    );
    expect(setStringAsync).toHaveBeenCalledWith(RUNTIME_CONTINUATION_PROMPTS.interrupted);
  });
});
