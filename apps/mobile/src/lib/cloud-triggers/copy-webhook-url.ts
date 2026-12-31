/**
 * Copying a trigger's webhook URL.
 *
 * The URL is the whole secret an inbound caller needs, so the copy is announced
 * through the accessibility channel as well as the toast: a screen-reader user
 * who cannot see a toast still hears that the URL is on the clipboard.
 */

import * as Clipboard from 'expo-clipboard';
import { toast } from 'sonner-native';

import { COPY_TOAST_DURATION_MS } from '@/components/agents/copy-toast-duration';
import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';

export async function copyWebhookUrl(url: string): Promise<void> {
  try {
    const copied = await Clipboard.setStringAsync(url);
    if (!copied) {
      throw new Error('Clipboard rejected webhook URL');
    }
    announcingToast.success(i18n.t('cloudAgent.triggers.urlCopied'), {
      duration: COPY_TOAST_DURATION_MS,
    });
  } catch {
    toast.error(i18n.t('common.couldNotCopyToClipboard'));
  }
}
