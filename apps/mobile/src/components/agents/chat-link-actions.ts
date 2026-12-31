import * as Clipboard from 'expo-clipboard';
import { Share } from 'react-native';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { openExternalUrl } from '@/lib/external-link';

import { COPY_TOAST_DURATION_MS } from './copy-toast-duration';

type ChatLinkAction = 'open' | 'copy' | 'share' | 'review-pr';

type ChatLinkActionOption = { kind: ChatLinkAction | 'cancel'; label: string };

export function buildChatLinkActionSheet({ isPrLink = false }: { isPrLink?: boolean } = {}) {
  const actions: ChatLinkActionOption[] = [
    ...(isPrLink ? ([{ kind: 'review-pr', label: i18n.t('common.reviewPr') }] as const) : []),
    { kind: 'open', label: i18n.t('agentChat.chatLink.openLink') },
    { kind: 'copy', label: i18n.t('common.copyLink') },
    { kind: 'share', label: i18n.t('agentChat.chatLink.shareLink') },
    { kind: 'cancel', label: i18n.t('common.cancel') },
  ];

  return {
    actions,
    options: actions.map(action => action.label),
    cancelButtonIndex: actions.length - 1,
  };
}

/**
 * The tap (not long-press) action sheet for a GitHub PR link. The accepted
 * contract is exactly four options: Review PR, Open in browser, Share, Cancel.
 * This is intentionally distinct from the long-press sheet, which also
 * offers Copy link.
 */
export function buildPrLinkTapActionSheet() {
  const actions: ChatLinkActionOption[] = [
    { kind: 'review-pr', label: i18n.t('common.reviewPr') },
    { kind: 'open', label: i18n.t('common.openInBrowser') },
    { kind: 'share', label: i18n.t('agentChat.chatLink.share') },
    { kind: 'cancel', label: i18n.t('common.cancel') },
  ];

  return {
    actions,
    options: actions.map(action => action.label),
    cancelButtonIndex: actions.length - 1,
  };
}

export function getSelectedChatLinkAction(
  sheet: ReturnType<typeof buildChatLinkActionSheet> | ReturnType<typeof buildPrLinkTapActionSheet>,
  index: number | undefined
): ChatLinkAction | null {
  if (index === undefined) {
    return null;
  }
  const action = sheet.actions[index];
  return action && action.kind !== 'cancel' ? action.kind : null;
}

function showRetryableError(message: string, retry: () => Promise<void>) {
  announcingToast.error(message, {
    action: {
      label: i18n.t('common.tryAgain'),
      onClick: () => {
        void retry();
      },
    },
  });
}

/**
 * Sheet-callback entry for chat link actions. The themed sheet renders in an
 * RN Modal (`useModal: true`), and the sheet library runs the select callback
 * before that Modal unmounts — so opening the browser or the share sheet from
 * the callback presents Safari / the share sheet from the dying sheet Modal,
 * and the page flashes then vanishes on iOS. Defer those presentations past
 * the sheet's 195 ms dismiss animation plus the Modal teardown. Copy needs
 * no presentation, so it runs at once.
 */
export const CHAT_LINK_SHEET_DISMISS_DELAY_MS = 400;

export function performChatLinkActionAfterSheet(
  action: Exclude<ChatLinkAction, 'review-pr'>,
  href: string
): void {
  if (action === 'open' || action === 'share') {
    setTimeout(() => {
      void performChatLinkAction(action, href);
    }, CHAT_LINK_SHEET_DISMISS_DELAY_MS);
    return;
  }
  void performChatLinkAction(action, href);
}

export async function performChatLinkAction(action: ChatLinkAction, href: string): Promise<void> {
  if (action === 'open') {
    await openExternalUrl(href, { retryOnError: true });
    return;
  }

  if (action === 'copy') {
    try {
      const copied = await Clipboard.setStringAsync(href);
      if (!copied) {
        throw new Error('Clipboard rejected link');
      }
      // Same duration as every other clipboard confirmation: on Android the
      // system clipboard preview covers the bottom-center toast region for
      // ~6s, so a default-length toast would be hidden for its whole life.
      announcingToast.success(i18n.t('agentChat.chatLink.linkCopied'), {
        duration: COPY_TOAST_DURATION_MS,
      });
    } catch {
      showRetryableError(i18n.t('agentChat.chatLink.couldNotCopyLink'), async () => {
        await performChatLinkAction('copy', href);
      });
    }
    return;
  }

  try {
    await Share.share({ message: href });
  } catch {
    showRetryableError(i18n.t('agentChat.chatLink.couldNotShareLink'), async () => {
      await performChatLinkAction('share', href);
    });
  }
}
