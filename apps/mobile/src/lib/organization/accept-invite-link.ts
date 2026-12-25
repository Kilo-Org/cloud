/**
 * The app link an organization invitation opens.
 *
 * Invitations are shared as `/users/accept-invite/<token>` links on the web, and
 * mobile receives them as `https://app.kilo.ai/...` universal links, `kiloapp://`
 * links, or the scheme-less path expo-router hands the native-intent handler.
 * The shared web route table (`UNIVERSAL_LINK_ROUTES`) is compiled into AASA and
 * the web interstitial, so mobile maps this one path beside it instead of editing
 * the table.
 */
const WEB_HOST_PATTERN = /^app\.kilo\.ai$/i;
const INVITE_PATH_PREFIX = '/users/accept-invite/';

export function acceptInviteHrefForToken(token: string): string {
  return `/(app)/accept-invite/${encodeURIComponent(token)}`;
}

function stripQueryAndHash(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

function webPathFromUrl(raw: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(raw);
  if (match === null) {
    return null;
  }
  const scheme = match[1] ?? '';
  const rest = stripQueryAndHash(match[2] ?? '');
  if (/^https$/i.test(scheme)) {
    const slash = rest.indexOf('/');
    if (slash === -1) {
      return null;
    }
    const authority = rest.slice(0, slash);
    if (authority.includes('@')) {
      return null;
    }
    const colon = authority.indexOf(':');
    const host = colon === -1 ? authority : authority.slice(0, colon);
    if (colon !== -1 && !/^\d{1,5}$/.test(authority.slice(colon + 1))) {
      return null;
    }
    if (!WEB_HOST_PATTERN.test(host)) {
      return null;
    }
    return rest.slice(slash);
  }
  if (/^kiloapp$/i.test(scheme)) {
    if (rest.startsWith('/')) {
      return rest;
    }
    const slash = rest.indexOf('/');
    const hostPart = slash === -1 ? rest : rest.slice(0, slash);
    const pathPart = slash === -1 ? '' : rest.slice(slash);
    if (WEB_HOST_PATTERN.test(hostPart)) {
      return pathPart === '' ? '/' : pathPart;
    }
    return `/${hostPart}${pathPart}`;
  }
  return null;
}

/**
 * Parse an incoming invitation link into the app route, or null when it names
 * anything else: another host, a missing token, a multi-segment path, or a
 * malformed encoding.
 */
export function parseAcceptInviteLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const pathname = trimmed.startsWith('/') ? stripQueryAndHash(trimmed) : webPathFromUrl(trimmed);
  if (pathname === null) {
    return null;
  }
  const normalized =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (!normalized.startsWith(INVITE_PATH_PREFIX)) {
    return null;
  }
  const remainder = normalized.slice(INVITE_PATH_PREFIX.length);
  if (remainder.length === 0 || remainder.includes('/')) {
    return null;
  }
  let token = '';
  try {
    token = decodeURIComponent(remainder);
  } catch {
    return null;
  }
  if (
    token.length === 0 ||
    token === '.' ||
    token === '..' ||
    token.includes('/') ||
    /[\s?#]/u.test(token)
  ) {
    return null;
  }
  return acceptInviteHrefForToken(token);
}
