/** The HTTP failure classes a backend request or provider failure copy distinguishes. */
export type BackendHttpStatusClass = 'unauthorized' | 'notFound' | 'rateLimited' | 'unavailable';

/** The 401 and 403 a credential refusal answers with. */
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
/** The 404 and 405 an absent endpoint or model answers with. */
const NOT_FOUND = 404;
const METHOD_NOT_ALLOWED = 405;
const TOO_MANY_REQUESTS = 429;
/** The first status that says the endpoint itself failed, not the request. */
const SERVER_ERROR = 500;

/**
 * The shared failure class a status names, or null when no class covers it.
 * Both request errors and provider failure copy read this, so a status boundary
 * never drifts between the two paths.
 */
export function classifyBackendHttpStatus(
  status: number | undefined
): BackendHttpStatusClass | null {
  if (status === UNAUTHORIZED || status === FORBIDDEN) {
    return 'unauthorized';
  }
  if (status === NOT_FOUND || status === METHOD_NOT_ALLOWED) {
    return 'notFound';
  }
  if (status === TOO_MANY_REQUESTS) {
    return 'rateLimited';
  }
  if (status !== undefined && status >= SERVER_ERROR) {
    return 'unavailable';
  }
  return null;
}
