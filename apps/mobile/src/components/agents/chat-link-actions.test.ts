import * as Clipboard from 'expo-clipboard';
import { AccessibilityInfo, Share } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner-native';

import { openExternalUrl } from '@/lib/external-link';

import {
  buildChatLinkActionSheet,
  buildPrLinkTapActionSheet,
  CHAT_LINK_SHEET_DISMISS_DELAY_MS,
  getSelectedChatLinkAction,
  performChatLinkAction,
  performChatLinkActionAfterSheet,
} from './chat-link-actions';

vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Share: { share: vi.fn(), dismissedAction: 'dismissedAction', sharedAction: 'sharedAction' },
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));

// Share.share and AccessibilityInfo.announceForAccessibility are vitest mock functions assigned via vi.mock above, not bound instance methods.
// eslint-disable-next-line typescript-eslint/unbound-method -- see above
const mockedShare = vi.mocked(Share.share);
// eslint-disable-next-line typescript-eslint/unbound-method -- see above
const mockedAnnounceForAccessibility = vi.mocked(AccessibilityInfo.announceForAccessibility);

describe('chat link actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('orders the approved actions and marks cancel', () => {
    const sheet = buildChatLinkActionSheet();

    expect(sheet.options).toEqual(['Open link', 'Copy link', 'Share link', 'Cancel']);
    expect(sheet.cancelButtonIndex).toBe(3);
    expect(getSelectedChatLinkAction(sheet, 0)).toBe('open');
    expect(getSelectedChatLinkAction(sheet, 1)).toBe('copy');
    expect(getSelectedChatLinkAction(sheet, 2)).toBe('share');
    expect(getSelectedChatLinkAction(sheet, 3)).toBeNull();
    expect(getSelectedChatLinkAction(sheet, undefined)).toBeNull();
  });

  it('prepends Review PR as the first option for PR links and keeps the existing order', () => {
    const sheet = buildChatLinkActionSheet({ isPrLink: true });

    expect(sheet.options).toEqual(['Review PR', 'Open link', 'Copy link', 'Share link', 'Cancel']);
    expect(sheet.cancelButtonIndex).toBe(4);
    expect(getSelectedChatLinkAction(sheet, 0)).toBe('review-pr');
    expect(getSelectedChatLinkAction(sheet, 1)).toBe('open');
    expect(getSelectedChatLinkAction(sheet, 2)).toBe('copy');
    expect(getSelectedChatLinkAction(sheet, 3)).toBe('share');
    expect(getSelectedChatLinkAction(sheet, 4)).toBeNull();
  });

  it('builds the tap sheet with Review PR / Open in browser / Share / Cancel', () => {
    const sheet = buildPrLinkTapActionSheet();

    expect(sheet.options).toEqual(['Review PR', 'Open in browser', 'Share', 'Cancel']);
    expect(sheet.cancelButtonIndex).toBe(3);
    expect(getSelectedChatLinkAction(sheet, 0)).toBe('review-pr');
    expect(getSelectedChatLinkAction(sheet, 1)).toBe('open');
    expect(getSelectedChatLinkAction(sheet, 2)).toBe('share');
    expect(getSelectedChatLinkAction(sheet, 3)).toBeNull();
    expect(getSelectedChatLinkAction(sheet, undefined)).toBeNull();
  });

  it('leaves non-PR link sheets byte-identical to the pre-PR behavior', () => {
    const sheet = buildChatLinkActionSheet({ isPrLink: false });

    expect(sheet.options).toEqual(['Open link', 'Copy link', 'Share link', 'Cancel']);
    expect(sheet.cancelButtonIndex).toBe(3);
  });

  it('omits Review PR when the flag is not supplied', () => {
    const sheet = buildChatLinkActionSheet();

    expect(sheet.options).toEqual(['Open link', 'Copy link', 'Share link', 'Cancel']);
    expect(getSelectedChatLinkAction(sheet, 0)).toBe('open');
  });

  it('opens the exact URL through the existing browser helper with retry enabled', async () => {
    await performChatLinkAction('open', 'https://kilo.ai/docs?source=chat#links');

    expect(openExternalUrl).toHaveBeenCalledWith('https://kilo.ai/docs?source=chat#links', {
      retryOnError: true,
    });
  });

  it('copies the exact URL and confirms success', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(true);

    await performChatLinkAction('copy', 'https://kilo.ai/docs');

    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('https://kilo.ai/docs');
    // Longer than the Sonner default: on Android the system clipboard preview
    // covers the bottom-center toast for its full default life.
    expect(toast.success).toHaveBeenCalledWith('Link copied', {
      duration: expect.any(Number),
    });
    const options = vi.mocked(toast.success).mock.calls[0]?.[1];
    if (!options || typeof options.duration !== 'number') {
      throw new Error('Expected a toast duration');
    }
    expect(options.duration).toBeGreaterThan(6000);
    expect(mockedAnnounceForAccessibility).toHaveBeenCalledWith('Link copied');
  });

  it('retries only copying after a clipboard failure', async () => {
    vi.mocked(Clipboard.setStringAsync)
      .mockRejectedValueOnce(new Error('clipboard unavailable'))
      .mockResolvedValueOnce(true);

    await performChatLinkAction('copy', 'https://kilo.ai/docs');

    expect(toast.error).toHaveBeenCalledWith('Could not copy link', {
      action: { label: 'Try again', onClick: expect.any(Function) },
    });
    expect(mockedAnnounceForAccessibility).toHaveBeenCalledWith('Could not copy link');
    const options = vi.mocked(toast.error).mock.calls[0]?.[1];
    if (!options?.action || typeof options.action !== 'object' || !('onClick' in options.action)) {
      throw new Error('Expected retry action');
    }

    options.action.onClick();
    await vi.waitFor(() => {
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2);
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(mockedShare).not.toHaveBeenCalled();
  });

  it('treats a false clipboard result as a retryable failure', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(false);

    await performChatLinkAction('copy', 'https://kilo.ai/docs');

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Could not copy link', {
      action: { label: 'Try again', onClick: expect.any(Function) },
    });
    expect(mockedAnnounceForAccessibility).toHaveBeenCalledWith('Could not copy link');
  });

  it('shares the exact URL without treating dismissal as failure', async () => {
    mockedShare.mockResolvedValue({ action: Share.dismissedAction, activityType: undefined });

    await performChatLinkAction('share', 'https://kilo.ai/docs');

    expect(mockedShare).toHaveBeenCalledWith({ message: 'https://kilo.ai/docs' });
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockedAnnounceForAccessibility).not.toHaveBeenCalled();
  });

  it('retries only sharing after a share failure', async () => {
    mockedShare
      .mockRejectedValueOnce(new Error('share unavailable'))
      .mockResolvedValueOnce({ action: Share.sharedAction, activityType: undefined });

    await performChatLinkAction('share', 'https://kilo.ai/docs');

    expect(toast.error).toHaveBeenCalledWith('Could not share link', {
      action: { label: 'Try again', onClick: expect.any(Function) },
    });
    expect(mockedAnnounceForAccessibility).toHaveBeenCalledWith('Could not share link');
    const options = vi.mocked(toast.error).mock.calls[0]?.[1];
    if (!options?.action || typeof options.action !== 'object' || !('onClick' in options.action)) {
      throw new Error('Expected retry action');
    }

    options.action.onClick();
    await vi.waitFor(() => {
      expect(mockedShare).toHaveBeenCalledTimes(2);
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
  });
});

describe('performChatLinkActionAfterSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  it('opens the browser only after the sheet dismiss delay', async () => {
    performChatLinkActionAfterSheet('open', 'https://example.com/pr/42');

    expect(openExternalUrl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CHAT_LINK_SHEET_DISMISS_DELAY_MS);
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/pr/42', {
      retryOnError: true,
    });
  });

  it('defers share and runs copy at once', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(true);
    performChatLinkActionAfterSheet('share', 'https://example.com/pr/42');
    performChatLinkActionAfterSheet('copy', 'https://example.com/pr/42');

    expect(mockedShare).not.toHaveBeenCalled();
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('https://example.com/pr/42');
    await vi.advanceTimersByTimeAsync(CHAT_LINK_SHEET_DISMISS_DELAY_MS);
    expect(mockedShare).toHaveBeenCalledWith({ message: 'https://example.com/pr/42' });
  });
});

afterEach(() => {
  vi.useRealTimers();
});
