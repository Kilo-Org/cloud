/**
 * Runtime-neutral credential-guard patterns shared by the internal-read-proxy Worker guards
 * (`services/internal-read-proxy`) and the STS contract audit allowlist. Keeping one definition
 * ensures SQL/APL admission and audit-relay validation agree on what counts as a credential.
 */

/**
 * Credential-like token prefixes, PostgreSQL connection URLs, and Sentry DSN-shaped URLs.
 * Case-insensitive so upper-cased copies are still rejected.
 */
export const INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN =
  /kilo_irp_|kilo_pat_|kilo_bot_|xaat-|xapt-|sntry[su]_|phx_|postgres(?:ql)?:\/\/|https?:\/\/[0-9a-f]+@[^/\s]+\/\d+/i;

/**
 * Pasted Authorization header guard applied to audit attributes and SQL admission. Requires a
 * non-operator 6+ char credential token and excludes SQL keywords so valid SQL array slices such
 * as `arr[t$authorization:basic + 1]` pass while pasted `Authorization: Bearer/Basic` headers fail.
 */
export const INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN =
  /(?<![.$\w])authorization\s*:\s*(?:bearer|basic)\s+(?!(?:and|or|is|in|as|from|where|then|else|end|null|true|false|collate)(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9][A-Za-z0-9._~+/=-]{5,}/i;
