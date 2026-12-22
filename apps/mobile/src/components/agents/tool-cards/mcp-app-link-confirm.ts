import { Alert, AppState } from 'react-native';

import { i18n } from '@/i18n';
import { openExternalUrl } from '@/lib/external-link';

type AlertButton = {
  readonly text: string;
  readonly style?: 'default' | 'cancel' | 'destructive';
  readonly onPress?: () => void;
};

type AlertOptions = {
  readonly cancelable?: boolean;
  readonly onDismiss?: () => void;
};

/**
 * A validated destination from an MCP App `ui/open-link` request.
 *
 * `url` is the WHATWG-parsed, canonical URL that is safe to hand to the
 * platform. `host` is the destination shown to the person in the confirmation
 * prompt, including a non-default port.
 */
export type McpAppExternalLink = {
  readonly url: string;
  readonly host: string;
};

const suffix = (...labels: string[]): string => `.${labels.join('.')}`;
const LOCAL_SUFFIXES = [
  suffix(['local', 'host'].join('')),
  suffix('local'),
  suffix(['local', 'domain'].join('')),
  suffix(['inter', 'nal'].join('')),
  suffix('home', 'arpa'),
] as const;

const FORBIDDEN_CHARACTERS = /[\u0000-\u001f\u007f\s\\]/u;

/** Exact public IPv4 parsing; WHATWG URL has already normalized numeric forms. */
function parseIpv4(host: string): readonly number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (match === null) {
    return null;
  }
  const octets = match.slice(1).map(Number);
  return octets.every(octet => octet >= 0 && octet <= 255) ? octets : null;
}

function isPublicIpv4(octets: readonly number[]): boolean {
  const [a, b, c] = octets;
  if (a === undefined || b === undefined || c === undefined) {
    return false;
  }
  if (a === 0 || a === 10 || a === 127) {
    return false;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return false;
  }
  if (a === 169 && b === 254) {
    return false;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return false;
  }
  if (a === 192 && b === 0 && c === 0) {
    return false;
  }
  if (a === 192 && b === 0 && c === 2) {
    return false;
  }
  if (a === 192 && b === 168) {
    return false;
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return false;
  }
  if (a === 198 && b === 51 && c === 100) {
    return false;
  }
  if (a === 203 && b === 0 && c === 113) {
    return false;
  }
  return a < 224;
}

function parseIpv6(raw: string): readonly number[] | null {
  if (raw === '' || raw.includes('%')) {
    return null;
  }
  const halves = raw.split('::');
  if (halves.length > 2) {
    return null;
  }
  const parseSide = (side: string): number[] | null => {
    if (side === '') {
      return [];
    }
    const tokens = side.split(':');
    if (tokens.some(token => token === '')) {
      return null;
    }
    const groups: number[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] ?? '';
      if (token.includes('.')) {
        if (index !== tokens.length - 1) {
          return null;
        }
        const ipv4 = parseIpv4(token);
        if (ipv4 === null) {
          return null;
        }
        const [a, b, c, d] = ipv4;
        if (a === undefined || b === undefined || c === undefined || d === undefined) {
          return null;
        }
        groups.push((a << 8) | b, (c << 8) | d);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/iu.test(token)) {
        return null;
      }
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (left === null || right === null) {
    return null;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  if (left.length + right.length >= 8) {
    return null;
  }
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function isPublicIpv6(groups: readonly number[]): boolean {
  const first = groups[0];
  const second = groups[1];
  if (first === undefined || second === undefined) {
    return false;
  }
  // Only global unicast (2000::/3) is public. This rejects ::, ::1, fc00::/7,
  // fe80::/10, ff00::/8, ::ffff:0:0/96 and other non-global ranges.
  if ((first & 0xe000) !== 0x2000) {
    return false;
  }
  // 6to4 embeds an IPv4 address that can itself be private.
  if (first === 0x2002) {
    return false;
  }
  if (first === 0x3fff) {
    return false;
  }
  if (first === 0x2001) {
    // Teredo, benchmarking, ORCHID/ORCHIDv2, and documentation.
    if (
      second === 0x0000 ||
      second === 0x0002 ||
      second === 0x0db8 ||
      (second & 0xfff0) === 0x0010 ||
      (second & 0xfff0) === 0x0020
    ) {
      return false;
    }
  }
  return true;
}

function validDnsName(host: string): boolean {
  if (host.length === 0 || host.length > 253) {
    return false;
  }
  if (!host.includes('.')) {
    return false;
  }
  for (const label of host.split('.')) {
    if (label.length === 0 || label.length > 63) {
      return false;
    }
    if (!/^[a-z0-9-]+$/u.test(label) || label.startsWith('-') || label.endsWith('-')) {
      return false;
    }
  }
  return !LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix));
}

/**
 * Validates an MCP App `ui/open-link` request. Only canonical public `https:`
 * URLs without credentials are allowed; everything else is rejected.
 */
export function parseMcpAppExternalLink(uri: string): McpAppExternalLink | null {
  if (!/^https:\/\//iu.test(uri) || FORBIDDEN_CHARACTERS.test(uri)) {
    return null;
  }
  const authority = /^https:\/\/([^/?#]*)/iu.exec(uri)?.[1] ?? '';
  if (authority.includes('@')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const rawHostname = parsed.hostname.toLowerCase();
  if (rawHostname === '') {
    return null;
  }
  const bracketed = /^\[([^\]]+)\]$/u.exec(rawHostname);
  if (bracketed !== null) {
    const address = bracketed[1] ?? '';
    if (address.includes('%')) {
      return null;
    }
    const groups = parseIpv6(address);
    if (groups === null || !isPublicIpv6(groups)) {
      return null;
    }
  } else {
    if (rawHostname.includes(':')) {
      return null;
    }
    const hostname = rawHostname.endsWith('.') ? rawHostname.slice(0, -1) : rawHostname;
    if (hostname === '') {
      return null;
    }
    const ipv4 = parseIpv4(hostname);
    if (ipv4 !== null) {
      if (!isPublicIpv4(ipv4)) {
        return null;
      }
    } else if (!validDnsName(hostname)) {
      return null;
    }
  }
  return { url: parsed.href, host: parsed.host.toLowerCase() };
}

/** How long a closed prompt suppresses the next one from the same view. */
const LINK_COOLDOWN_MS = 1_000;

type AlertFn = (
  title: string,
  message?: string,
  buttons?: AlertButton[],
  options?: AlertOptions
) => void;

export type McpAppLinkHandlerDeps = {
  readonly alert?: AlertFn;
  readonly openExternalUrl?: (url: string, options?: { retryOnError?: boolean }) => void;
  readonly appState?: () => string;
  readonly now?: () => number;
  readonly cooldownMs?: number;
};

export type McpAppLinkHandler = {
  readonly handle: (uri: string) => void;
  readonly dispose: () => void;
};

/**
 * The per-view handler for `ui/open-link`. Every public HTTPS destination is
 * shown to the person behind a Cancel/Open native confirmation; the view
 * cannot pre-approve hosts to skip the prompt. Only one prompt is open at a time,
 * a dismissed prompt cools down briefly to prevent alert-loop flooding, and
 * teardown invalidates any late button callback.
 */
export function createMcpAppLinkHandler(deps: McpAppLinkHandlerDeps = {}): McpAppLinkHandler {
  const alert = deps.alert ?? Alert.alert;
  const open = deps.openExternalUrl ?? openExternalUrl;
  const appState = deps.appState ?? (() => AppState.currentState);
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = deps.cooldownMs ?? LINK_COOLDOWN_MS;

  let disposed = false;
  let alertOpen = false;
  let cooldownUntil = 0;

  const handle = (uri: string): void => {
    if (disposed || alertOpen || now() < cooldownUntil) {
      return;
    }
    const link = parseMcpAppExternalLink(uri);
    if (link === null || appState() !== 'active') {
      return;
    }
    alertOpen = true;
    let settled = false;
    const release = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      alertOpen = false;
      cooldownUntil = now() + cooldownMs;
    };
    alert(
      i18n.t('agentChat.markdownLink.hostConfirmTitle'),
      i18n.t('agentChat.markdownLink.hostConfirmMessage', { host: link.host }),
      [
        {
          text: i18n.t('common.cancel'),
          style: 'cancel',
          onPress: release,
        },
        {
          text: i18n.t('agentChat.markdownLink.open'),
          onPress: () => {
            if (disposed || settled) {
              release();
              return;
            }
            release();
            open(link.url, { retryOnError: true });
          },
        },
      ],
      { cancelable: true, onDismiss: release }
    );
  };

  const dispose = (): void => {
    disposed = true;
  };

  return { handle, dispose };
}
