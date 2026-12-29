/**
 * Extract the token from an `Authorization: Bearer <token>` header value.
 * The "Bearer" prefix is matched case-insensitively per RFC 6750 §2.1.
 * Returns `null` if the header is missing or malformed.
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (trimmed.slice(0, 7).toLowerCase() !== 'bearer ') return null;
  return trimmed.slice(7).trim() || null;
}

/**
 * Extract the token from an `Authorization: Bearer <token>` header value using the strict
 * RFC 6750 §2.1 grammar: case-insensitive `Bearer` scheme (RFC 9110 §11.1), one or more
 * literal SP characters, and a non-empty b64token. Does not trim. Returns `null` on failure.
 */
export function extractStrictBearerToken(authHeader: string | null | undefined): string | null {
  if (typeof authHeader !== 'string') return null;
  return /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i.exec(authHeader)?.[1] ?? null;
}
