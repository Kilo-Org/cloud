import { parseKiloWebPath } from '@kilocode/app-shared/universal-links';

const WEB_INVITE_PATH = /^\/users\/accept-invite\/([^/]+)$/;
const APP_INVITE_PATH = /^\/(?:\(app\)\/)?accept-invite\/([^/]+)$/;

function normalisedPath(path: string): string | null {
  const trimmed = path.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    const end = trimmed.search(/[?#]/);
    const pathname = end === -1 ? trimmed : trimmed.slice(0, end);
    const withoutTrailingSlash = pathname.replace(/\/+$/, '');
    return withoutTrailingSlash.length === 0 ? null : withoutTrailingSlash;
  }
  return parseKiloWebPath(trimmed);
}

function decodeToken(segment: string): string | null {
  try {
    const token = decodeURIComponent(segment);
    return token.length === 0 ? null : token;
  } catch {
    return null;
  }
}

/**
 * The in-app destination for an organization invitation URL, or null for every
 * other link. Both the public `https://app.kilo.ai/users/accept-invite/<token>`
 * form and the app scheme's `/users/accept-invite/<token>` form resolve to the
 * signed-in shell's acceptance screen; the pending deep-link slot carries the
 * href until sign-in settles.
 */
export function acceptInviteHref(path: string): string | null {
  const pathname = normalisedPath(path);
  if (pathname === null) {
    return null;
  }
  const match = WEB_INVITE_PATH.exec(pathname) ?? APP_INVITE_PATH.exec(pathname);
  const rawToken = match?.[1];
  if (rawToken === undefined) {
    return null;
  }
  const token = decodeToken(rawToken);
  if (token === null) {
    return null;
  }
  return `/(app)/accept-invite/${encodeURIComponent(token)}`;
}
