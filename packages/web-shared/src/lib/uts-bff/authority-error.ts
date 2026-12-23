import 'server-only';
import { z } from 'zod';
import { readBoundedAuthorityJson } from './web-authority-transport';

/**
 * The one grammar for a stable UTS error code (OAuth, browser callback and operator refusals).
 * Codes are lowercase snake_case, 1-64 characters; anything else is not a UTS code.
 */
export const UTS_ERROR_CODE_PATTERN = /^[a-z_]{1,64}$/;

/** The JSON body shape carrying a stable UTS error code. */
export const UtsAuthorityErrorBodySchema = z.object({
  error: z.string().regex(UTS_ERROR_CODE_PATTERN),
});

/** The stable error code of an already-parsed body, or null when absent or malformed. */
export function utsAuthorityErrorCode(raw: unknown): string | null {
  const parsed = UtsAuthorityErrorBodySchema.safeParse(raw);
  return parsed.success ? parsed.data.error : null;
}

/** `code` when it is a valid UTS error code, else `fallback`. */
export function utsErrorCodeOr(code: string | null, fallback: string): string {
  return code !== null && UTS_ERROR_CODE_PATTERN.test(code) ? code : fallback;
}

export type AuthorityRefusal = { refused: false } | { refused: true; error: string };

/**
 * Classify a response from an operator route using that route's own refusal status set. Every
 * status outside the set stays non-refusal (for example 409 on signing-key is unavailable, while
 * 409 on credential recovery is a refusal); a malformed refusal body falls back to `refused`.
 */
export function classifyAuthorityRefusal(
  status: number,
  refusalStatuses: ReadonlySet<number>,
  rawBody: unknown
): AuthorityRefusal {
  if (!refusalStatuses.has(status)) return { refused: false };
  return { refused: true, error: utsAuthorityErrorCode(rawBody) ?? 'refused' };
}

/**
 * Read and classify one operator response body, consuming the bounded body only when the route's
 * status set marks it a refusal.
 */
export async function readAuthorityRefusal(
  response: Response,
  refusalStatuses: ReadonlySet<number>
): Promise<AuthorityRefusal> {
  // Classify the status through the shared helper first so every route uses one decision; only
  // consume the bounded body when the route's status set actually marks it a refusal.
  const statusOnly = classifyAuthorityRefusal(response.status, refusalStatuses, undefined);
  if (!statusOnly.refused) return statusOnly;
  return classifyAuthorityRefusal(
    response.status,
    refusalStatuses,
    await readBoundedAuthorityJson(response)
  );
}
