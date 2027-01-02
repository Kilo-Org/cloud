import { Alert } from 'react-native';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { openExternalUrl } from '@/lib/external-link';
import { getTrustedHostsHasLoaded, isTrustedHost, trustHost } from '@/lib/hooks/use-trusted-hosts';

import { parseLinkUrl } from './markdown-link-url';

export { formatLinkHost } from './markdown-link-url';

/**
 * Opens a markdown link. HTTP(S) links confirm the host first unless it is
 * already trusted; every other scheme opens through openExternalUrl directly.
 * Never returns a promise so callers can fire-and-forget it like the default
 * renderer press.
 */
export function confirmAndOpenMarkdownLink(href: string, { label }: { label?: string } = {}): void {
  if (!/^https?:\/\//i.test(href)) {
    void openExternalUrl(href, { label });
    return;
  }

  const parsed = parseLinkUrl(href);
  if (parsed === null) {
    toast.error(i18n.t('agentChat.markdownLink.invalidLink'));
    return;
  }
  const { host } = parsed;
  const canonicalHref = parsed.href;

  // Never skip confirm before the trusted-host store has loaded: an untrusted
  // default must still show the Alert.
  if (getTrustedHostsHasLoaded() && isTrustedHost(host)) {
    void openExternalUrl(canonicalHref, { label, retryOnError: true });
    return;
  }

  Alert.alert(
    i18n.t('agentChat.markdownLink.hostConfirmTitle'),
    i18n.t('agentChat.markdownLink.hostConfirmMessage', { host }),
    [
      { text: i18n.t('common.cancel'), style: 'cancel' },
      {
        text: i18n.t('agentChat.markdownLink.open'),
        onPress: () => {
          void openExternalUrl(canonicalHref, { label, retryOnError: true });
        },
      },
      {
        text: i18n.t('agentChat.markdownLink.trustThisHost'),
        onPress: () => {
          trustHost(host);
          void openExternalUrl(canonicalHref, { label, retryOnError: true });
        },
      },
    ],
    // Android back dismisses, which equals Cancel: nothing opens and no host is trusted.
    { cancelable: true }
  );
}

let viewLinkConfirmOpen = false;

/**
 * Opens a link an MCP Apps view asked for. The request comes from the server's
 * own page and carries no proof of a tap, so every request asks the person and
 * a trusted host does not skip it. Only `https` opens, and a view that asks
 * again while the question is up gets no second one.
 */
export function confirmAndOpenViewLink(href: string): void {
  const parsed = /^https:\/\//i.test(href) ? parseLinkUrl(href) : null;
  if (parsed === null) {
    toast.error(i18n.t('agentChat.markdownLink.invalidLink'));
    return;
  }
  const { host } = parsed;
  const canonicalHref = parsed.href;
  if (viewLinkConfirmOpen) {
    return;
  }
  viewLinkConfirmOpen = true;
  const settle = () => {
    viewLinkConfirmOpen = false;
  };
  Alert.alert(
    i18n.t('agentChat.markdownLink.hostConfirmTitle'),
    i18n.t('agentChat.markdownLink.hostConfirmMessage', { host }),
    [
      { text: i18n.t('common.cancel'), style: 'cancel', onPress: settle },
      {
        text: i18n.t('agentChat.markdownLink.open'),
        onPress: () => {
          settle();
          void openExternalUrl(canonicalHref, { retryOnError: true });
        },
      },
    ],
    { cancelable: true, onDismiss: settle }
  );
}
