import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { decodeJwt } from 'jose';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';

// Unverified claims only select a verifier or policy; decoding never admits a request.
export function matchAuthorizationBearer<T>(
  authorization: string | null,
  match: (claims: ReturnType<typeof decodeJwt>) => T | null | undefined,
  { utsOnly = false, fragments = true }: { utsOnly?: boolean; fragments?: boolean } = {}
): T | null {
  if (authorization === null) return null;
  const values = !fragments
    ? authorization.length > MAX_AUTHORIZATION_LENGTH
      ? []
      : [authorization]
    : authorization.slice(0, MAX_AUTHORIZATION_LENGTH).split(',');
  for (const value of values) {
    const token = extractBearerToken(value);
    if (token === null || (utsOnly && kiloApiBearerFamily(token) !== 'uts')) continue;
    try {
      const result = match(decodeJwt(token));
      if (result) return result;
    } catch {
      // Malformed tokens are non-matches for policy selection.
    }
  }
  return null;
}
