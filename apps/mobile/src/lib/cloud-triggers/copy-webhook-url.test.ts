import * as Clipboard from 'expo-clipboard';
import { toast } from 'sonner-native';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { COPY_TOAST_DURATION_MS } from '@/components/agents/copy-toast-duration';
import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';

import { copyWebhookUrl } from './copy-webhook-url';

vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const URL = 'https://example.com/api/webhooks/trigger-1';

describe('copyWebhookUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('announces success when the clipboard write resolves true', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(true);

    await copyWebhookUrl(URL);

    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(URL);
    expect(announcingToast.success).toHaveBeenCalledWith(i18n.t('cloudAgent.triggers.urlCopied'), {
      duration: COPY_TOAST_DURATION_MS,
    });
    expect(announcingToast.error).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports failure when the clipboard write resolves false', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(false);

    await copyWebhookUrl(URL);

    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotCopyToClipboard'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports failure when the clipboard write resolves undefined', async () => {
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(undefined as unknown as boolean);

    await copyWebhookUrl(URL);

    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotCopyToClipboard'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports failure when the clipboard write rejects', async () => {
    vi.mocked(Clipboard.setStringAsync).mockRejectedValue(new Error('clipboard unavailable'));

    await copyWebhookUrl(URL);

    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotCopyToClipboard'));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
