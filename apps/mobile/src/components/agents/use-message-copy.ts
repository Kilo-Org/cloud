import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { useCallback } from 'react';
import { ActionSheetIOS, Platform } from 'react-native';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';

import { resolveChildSessionCallbackCopyText } from './child-session-callback';
import { collectCopyableText, messageTextParts } from './collect-copyable-text';
import { COPY_TOAST_DURATION_MS } from './copy-toast-duration';

/**
 * The message's own text for Copy message: a child session callback contributes
 * its structured result or failure message instead of the raw prompt.
 */
export function getMessageCopyText(message: StoredMessage): string {
  const text = collectCopyableText({ parts: messageTextParts(message.parts) });
  return message.info.role === 'user' ? resolveChildSessionCallbackCopyText(text) : text;
}

export function useMessageCopy() {
  const copyMessage = useCallback(async (message: StoredMessage) => {
    // Copy message puts the message's own text on the clipboard: the thinking
    // block above a reply and its tool calls are not message content.
    const text = getMessageCopyText(message);
    if (!text) {
      return;
    }

    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [i18n.t('agentChat.messageDetails.copyText'), i18n.t('common.cancel')],
          cancelButtonIndex: 1,
        },
        buttonIndex => {
          if (buttonIndex === 0) {
            void performCopy(text);
          }
        }
      );
      return;
    }

    await performCopy(text);
  }, []);

  return { copyMessage };
}

/**
 * Immediate clipboard write used by the message-details sheet and by the
 * a11y/ActionSheet copy path after the user confirms. Success haptic + toast;
 * failure → error toast (caller keeps its UI open).
 */
export async function performCopy(text: string): Promise<void> {
  try {
    await Clipboard.setStringAsync(text);
    notificationHaptic(Haptics.NotificationFeedbackType.Success);
    toast.success(i18n.t('common.copiedToClipboard'), { duration: COPY_TOAST_DURATION_MS });
  } catch {
    toast.error(i18n.t('common.couldNotCopyToClipboard'));
  }
}
