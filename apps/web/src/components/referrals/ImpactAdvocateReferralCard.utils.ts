// Kilo Pass is the only live Impact Advocate referral program.
export const IMPACT_ADVOCATE_TOKEN_URL = '/api/impact-advocate/token?product=kilo_pass';

export const IMPACT_ADVOCATE_TOKEN_QUERY_KEY = 'impact-advocate-widget-token' as const;

/** Upper bound for both staleTime and gcTime of a cached referral token: 1 hour. */
export const IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS = 60 * 60 * 1000;

/** Refresh shortly before the server-issued token expires instead of serving an expired token. */
export const IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS = 60 * 1000;

export type ImpactAdvocateWidgetToken = {
  token: string;
  widgetId: string;
  expiresAt?: string;
  expiresIn?: number;
};

function decodeBase64UrlJson(segment: string): unknown {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return JSON.parse(atob(padded)) as unknown;
}

/**
 * Reads the `exp` claim (Unix seconds) from a JWT without verifying it. The token was issued by
 * our own server over the same-origin fetch, so this is only a cache-expiry hint.
 */
export function decodeImpactAdvocateJwtExpiryMs(token: string): number | null {
  const segments = token.split('.');
  if (segments.length < 2) return null;

  let payload: unknown;
  try {
    payload = decodeBase64UrlJson(segments[1]);
  } catch {
    return null;
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const exp = (payload as Record<string, unknown>).exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return null;
  return exp * 1000;
}

/**
 * Resolves the server-issued expiry of a widget token, preferring explicit metadata over the
 * JWT `exp` fallback. Returns `null` when no trustworthy expiry is available.
 */
export function getImpactAdvocateTokenExpiryMs(
  token: ImpactAdvocateWidgetToken | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!token?.token) return null;

  if (typeof token.expiresAt === 'string') {
    const expiresAtMs = Date.parse(token.expiresAt);
    if (Number.isFinite(expiresAtMs)) return expiresAtMs;
  }

  if (
    typeof token.expiresIn === 'number' &&
    Number.isFinite(token.expiresIn) &&
    token.expiresIn > 0
  ) {
    return nowMs + token.expiresIn * 1000;
  }

  return decodeImpactAdvocateJwtExpiryMs(token.token);
}

/**
 * Reports whether a token is past its server-issued expiry. `referenceMs` anchors relative
 * `expiresIn` metadata to when the token was cached, so an old cached token cannot appear
 * unexpired just because it is being read later. Unknown expiry is not treated as expired.
 */
export function isImpactAdvocateTokenExpired(
  token: ImpactAdvocateWidgetToken | null | undefined,
  nowMs: number = Date.now(),
  referenceMs: number = nowMs
): boolean {
  const expiryMs = getImpactAdvocateTokenExpiryMs(token, referenceMs);
  return expiryMs !== null && expiryMs <= nowMs;
}

/**
 * Derives the query `staleTime` from the server-issued token expiry minus the refresh buffer,
 * capped at the maximum token lifetime. Unknown or already-expired tokens fail closed to `0`.
 */
export function getImpactAdvocateTokenStaleTimeMs(
  token: ImpactAdvocateWidgetToken | null | undefined,
  nowMs: number = Date.now()
): number {
  const expiryMs = getImpactAdvocateTokenExpiryMs(token, nowMs);
  if (expiryMs === null) return 0;

  const remainingMs = expiryMs - nowMs - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS;
  if (remainingMs <= 0) return 0;
  return Math.min(remainingMs, IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS);
}

export function getImpactAdvocateTokenQueryKey(userId: string, email: string) {
  return [IMPACT_ADVOCATE_TOKEN_QUERY_KEY, userId, email] as const;
}
