/**
 * Runtime-neutral credential-guard patterns shared by the internal-read-proxy Worker guards
 * (`services/internal-read-proxy`) and the STS contract audit allowlist. The credential-prefix
 * pattern guards SQL/APL admission, preview and attribute redaction, and audit validation; the
 * Authorization-header pattern guards SQL preview redaction and audit validation. Audit
 * validation also applies its own exact-value patterns alongside both.
 */

/** Prefix of every internal-read-proxy bearer token (`kilo_irp_<service>_<secret>`). */
export const INTERNAL_READ_PROXY_TOKEN_PREFIX = 'kilo_irp_';

/**
 * Redaction placeholders substituted into string cells by the internal-read-proxy redactor,
 * shared by the Worker redaction paths and the offline replay client.
 */
export const INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS = {
  ip: '[ip]',
  secret: '[secret]',
  email: '[email]',
  truncated: '[truncated]',
} as const;

/**
 * Regex sources for upstream vendor credential prefixes (Sentry auth tokens, xAI/Anthropic-style
 * keys, PostHog project keys, etc.). Defined once so admission guards, token validation, and
 * response/preview redaction cannot drift.
 */
export const INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES = [
  'xaat-',
  'xapt-',
  'sntry[su]_',
  'phx_',
] as const;

type UpstreamCredentialPrefix = (typeof INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES)[number];

/** Body matcher for each upstream credential prefix; kept beside the prefix list. */
const UPSTREAM_CREDENTIAL_BODIES: Readonly<Record<UpstreamCredentialPrefix, string>> = {
  'xaat-': '[A-Za-z0-9_-]+',
  'xapt-': '[A-Za-z0-9_-]+',
  'sntry[su]_': '[A-Za-z0-9_+/=-]+',
  phx_: '[A-Za-z0-9_-]+',
};

/** Full upstream credential regex sources, derived from the canonical prefix list. */
export const INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PATTERNS: readonly string[] =
  INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES.map(
    prefix => `${prefix}${UPSTREAM_CREDENTIAL_BODIES[prefix]}`
  );

/**
 * Credential-like token prefixes, PostgreSQL connection URLs, and Sentry DSN-shaped URLs.
 * Used by SQL/APL admission, preview and attribute redaction, and audit validation.
 * Case-insensitive so upper-cased copies are still rejected.
 */
export const INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN = new RegExp(
  `${INTERNAL_READ_PROXY_TOKEN_PREFIX}|kilo_pat_|kilo_bot_|${INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES.join('|')}|postgres(?:ql)?:\\/\\/|https?:\\/\\/[0-9a-f]+@[^/\\s]+\\/\\d+`,
  'i'
);

/**
 * Pasted Authorization header guard used by SQL preview redaction and audit validation (SQL/APL
 * admission checks only the credential-prefix pattern). Requires a non-operator 6+ char
 * credential token and excludes SQL keywords so valid SQL array slices such as
 * `arr[t$authorization:basic + 1]` pass while pasted `Authorization: Bearer/Basic` headers fail.
 */
export const INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN =
  /(?<![.$\w])authorization\s*:\s*(?:bearer|basic)\s+(?!(?:and|or|is|in|as|from|where|then|else|end|null|true|false|collate)(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9][A-Za-z0-9._~+/=-]{5,}/i;
