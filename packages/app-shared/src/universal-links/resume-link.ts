/**
 * Session resume links: the universal link a device advertises for the session
 * it is showing, plus the parse side that restores the session AND the position
 * on another device.
 *
 * The position rides the `?at=` query of the same link the app is already
 * claimed for — AASA and the Android intent filters compile from `routes.ts`,
 * so no new link, host or private channel is introduced. The path half
 * (`/cloud/sessions/<id>`) is the row at `routes.ts`, whose app target is the
 * session screen. `anchorPosition` is the single place both platforms turn the
 * stored anchor into a position, which is what makes the restored position
 * identical on iOS, Android and web.
 */

import {
  KILO_WEB_ORIGIN,
  UNIVERSAL_LINK_ROUTES,
  parseKiloWebUrl,
  resolveIncomingUrlFromParsed,
} from './routes';

/** Query parameter that carries the anchor message id. */
export const SESSION_RESUME_ANCHOR_PARAM = 'at';

/** App target of the session-detail row in `UNIVERSAL_LINK_ROUTES`. */
const SESSION_DETAIL_APP_PATH = '/(app)/agent-chat/<1>';

const sessionDetailWebPath = UNIVERSAL_LINK_ROUTES.find(
  route => route.appPath === SESSION_DETAIL_APP_PATH
)?.webPath;

if (
  sessionDetailWebPath === undefined ||
  !sessionDetailWebPath.startsWith('/') ||
  !sessionDetailWebPath.endsWith('/*') ||
  sessionDetailWebPath.indexOf('*') !== sessionDetailWebPath.length - 1
) {
  throw new Error(
    `UNIVERSAL_LINK_ROUTES must contain a single-wildcard session-detail row targeting ${SESSION_DETAIL_APP_PATH}`
  );
}

/** Web path prefix derived from the session-detail row in `UNIVERSAL_LINK_ROUTES`. */
const SESSION_PATH_PREFIX = sessionDetailWebPath.slice(0, -1);

/** Host is the associated domain; see `apps/mobile/app.config.ts` applinks. */
const WEB_ORIGIN = KILO_WEB_ORIGIN;

export type SessionResumeTarget = {
  readonly sessionId: string;
  /** Message the resumed device should land on; omitted/null = session top. */
  readonly anchorMessageId?: string | null;
};

export type IncomingResume = {
  readonly href: string;
  readonly anchorMessageId: string | null;
};

/**
 * Build the universal link another device opens to resume this session.
 */
export function sessionResumeUrl({ sessionId, anchorMessageId }: SessionResumeTarget): string {
  const base = `${WEB_ORIGIN}${SESSION_PATH_PREFIX}${encodeURIComponent(sessionId)}`;

  if (typeof anchorMessageId !== 'string' || anchorMessageId.length === 0) {
    return base;
  }

  return `${base}?${SESSION_RESUME_ANCHOR_PARAM}=${encodeURIComponent(anchorMessageId)}`;
}

/**
 * Raw URL → app href plus the anchor, so a caller navigates to
 * `href?at=<anchor>`. Uses the same path translation and URL parse as
 * `resolveIncomingUrl`.
 */
export function resolveIncomingResume(raw: string): IncomingResume | null {
  const parsed = parseKiloWebUrl(raw);
  const href = resolveIncomingUrlFromParsed(parsed);
  if (href === null) {
    return null;
  }

  return { href, anchorMessageId: readAnchorParam(parsed?.query ?? null) };
}

/**
 * Index of the anchor in the server-ordered message id list, or null when the
 * anchor is absent from it. Both platforms resolve a stored anchor through
 * this function.
 */
export function anchorPosition(
  orderedMessageIds: readonly string[],
  anchorMessageId: string
): number | null {
  if (typeof anchorMessageId !== 'string' || anchorMessageId.length === 0) {
    return null;
  }

  const index = orderedMessageIds.indexOf(anchorMessageId);
  return index < 0 ? null : index;
}

/**
 * Query value of `at` in a parsed query string, decoded once; null when missing
 * or unusable.
 */
function readAnchorParam(query: string | null): string | null {
  if (query === null || query.length === 0) {
    return null;
  }

  for (const pair of query.split('&')) {
    if (pair.length === 0) {
      continue;
    }

    const equals = pair.indexOf('=');
    const key = equals < 0 ? pair : pair.slice(0, equals);
    if (decodeComponent(key) !== SESSION_RESUME_ANCHOR_PARAM) {
      continue;
    }

    if (equals < 0) {
      return null;
    }

    const value = decodeComponent(pair.slice(equals + 1));
    return value !== null && value.length > 0 ? value : null;
  }

  return null;
}

/** Percent-decode once; null when the encoding is malformed. Never throws. */
function decodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
