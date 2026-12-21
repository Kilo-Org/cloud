/** Shared limits, reasons and public diagnostics of third-party Client ID Metadata Documents. */

export const CLIENT_METADATA_MAX_BYTES = 8 * 1024;
export const THIRD_PARTY_CLIENT_DOCUMENT_MAX_BYTES = 16 * 1024;
export const CACHE_MIN = 5 * 60;
export const CACHE_MAX = 24 * 60 * 60;
export const THIRD_PARTY_CLIENT_ID_MAX_LENGTH = 2048;
export const THIRD_PARTY_CLIENT_ID_PATTERN_SOURCE = '^https://[^/?#]+/[^?#]+$';
export const THIRD_PARTY_CLIENT_ID_PATTERN = new RegExp(THIRD_PARTY_CLIENT_ID_PATTERN_SOURCE);
export const THIRD_PARTY_CLIENT_NAME_MAX_LENGTH = 200;
export const THIRD_PARTY_REDIRECT_URIS_MAX_COUNT = 32;
export const ETAG_MAX = 256;
/** The refusal of a document whose `client_id` is not the fetched URL (CIMD section 6.1). */
export const CLIENT_ID_MISMATCH_REASON = 'document names another client id';
/** The refusal of a document whose Cache-Control forbids shared-cache storage (RFC 9111). */
export const CLIENT_METADATA_NOT_CACHEABLE_REASON = 'not cacheable';

const ID_PROBLEM_DESCRIPTIONS = {
  'too long': `client_id URL exceeds ${THIRD_PARTY_CLIENT_ID_MAX_LENGTH} characters`,
  'not a URL': 'client_id must be a valid HTTPS URL',
  'not HTTPS': 'client_id must use the https scheme',
  'not in canonical form': 'client_id URL must be in canonical form',
  'carries credentials': 'client_id URL must not include user info',
  'names a port': 'client_id URL must not specify a port',
  'has a query or fragment': 'client_id URL must not include a query or fragment',
  'has no path': 'client_id URL must include a non-root path',
  'names an IP address': 'client_id host must be a domain name, not an IP address',
  'does not name a domain': 'client_id host must be a public domain name with at least two labels',
  'names a private host': 'client_id host must be publicly reachable',
  'names a Kilo host': 'client_id host must not use a Kilo domain',
} as const;
export type ClientIdProblem = keyof typeof ID_PROBLEM_DESCRIPTIONS;

const document = 'client_id metadata document';
const METADATA_REFUSAL_DESCRIPTIONS = {
  redirected: `${document} redirected; redirects are not followed`,
  'not JSON': `${document} must have an application/json Content-Type`,
  'body too large': `${document} exceeds ${CLIENT_METADATA_MAX_BYTES / 1024} KiB`,
  'body is not UTF-8': `${document} must be valid UTF-8`,
  'body is not JSON': `${document} is not valid JSON`,
  'document does not validate': `${document} failed schema validation`,
  [CLIENT_ID_MISMATCH_REASON]: `${document} client_id does not match the document URL`,
  'unexpected 304': `${document} returned 304 without a cached copy`,
  [CLIENT_METADATA_NOT_CACHEABLE_REASON]: `${document} may not be stored by a shared cache`,
} as const;
export type ClientRefusalReason = keyof typeof METADATA_REFUSAL_DESCRIPTIONS;

export const PUBLIC_CLIENT_REFUSAL_DESCRIPTIONS = new Map<string, string>([
  ...Object.entries(ID_PROBLEM_DESCRIPTIONS).map(([p, d]) => [`client id ${p}`, d] as const),
  ...Object.entries(METADATA_REFUSAL_DESCRIPTIONS),
]);
