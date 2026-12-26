import { Alert } from 'react-native';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { openExternalUrl } from '@/lib/external-link';
import { getTrustedHostsHasLoaded, isTrustedHost, trustHost } from '@/lib/hooks/use-trusted-hosts';
import { parseHttpUrlAuthority } from '@/lib/url-authority';

type ParsedLink = {
  url: URL;
  host: string;
};

/**
 * Parses an absolute link and normalizes its host for display. Rejects URLs
 * whose authority contains a backslash or is malformed for HTTP(S), because
 * the WHATWG URL parser treats backslashes as path delimiters while native
 * RFC 3986 parsers may treat them as userinfo, producing a different host.
 */
function parseLinkUrl(href: string): ParsedLink | null {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (!schemeMatch) {
    return null;
  }
  const scheme = (schemeMatch[1] ?? '').toLowerCase();
  const rest = href.slice(schemeMatch[0].length);

  if (scheme === 'http' || scheme === 'https') {
    // HTTP(S) requires a well-formed "//" authority; the shared authority
    // parser rejects backslashes and malformed authorities. Display and trust
    // the host the WHATWG URL parser canonicalizes, since that is the endpoint
    // the browser opens (IDNA, Unicode dots, and numeric IPv4 all fold).
    if (parseHttpUrlAuthority(href) === null) {
      return null;
    }
    try {
      const url = new URL(href);
      return { url, host: formatParsedHost(url) };
    } catch {
      return null;
    }
  }

  if (rest.startsWith('//') || rest.startsWith('\\')) {
    const authorityStart = rest.startsWith('//') ? 2 : 0;
    const authority = /^[^/?#]*/.exec(rest.slice(authorityStart))?.[0] ?? '';
    if (authority.includes('\\')) {
      return null;
    }
  }

  try {
    const url = new URL(href);
    return { url, host: formatParsedHost(url) };
  } catch {
    return null;
  }
}

/**
 * Display and trust key for a parsed URL's canonical host: its lowercased
 * hostname, plus ":port" only when the URL parser kept a non-default port.
 */
function formatParsedHost(url: URL): string {
  const hostname = url.hostname.toLowerCase();
  return url.port !== '' ? `${hostname}:${url.port}` : hostname;
}

/**
 * Display key for a link's host: lowercased hostname, plus ":port" only when
 * the port is not the protocol default. Returns null when the URL cannot be
 * parsed.
 */
export function formatLinkHost(href: string): string | null {
  return parseLinkUrl(href)?.host ?? null;
}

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
  const canonicalHref = parsed.url.href;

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
  const canonicalHref = parsed.url.href;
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
