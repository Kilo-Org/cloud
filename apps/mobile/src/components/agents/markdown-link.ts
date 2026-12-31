import { type ReactNode } from 'react';
import { type AccessibilityActionInfo } from 'react-native';

import { i18n } from '@/i18n';

import { formatLinkHost } from './markdown-link-confirm';

/** Accessible label for a markdown link: explicit title, else visible link text, else the URL host. */
export function resolveLinkAccessibilityLabel(
  children: string | ReactNode[],
  href: string,
  title?: string
): string {
  if (title?.trim()) {
    return title.trim();
  }
  if (!Array.isArray(children) && children.trim()) {
    return children.trim();
  }
  const host = formatLinkHost(href);
  if (host) {
    return host;
  }
  return href;
}

export function getLinkAccessibilityActions(
  enabled: boolean
): AccessibilityActionInfo[] | undefined {
  return enabled
    ? [{ name: 'showLinkActions', label: i18n.t('agentChat.chatLink.showLinkActions') }]
    : undefined;
}
