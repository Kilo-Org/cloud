/**
 * Runtime-neutral credential-guard patterns shared by the internal-read-proxy Worker guards
 * (`services/internal-read-proxy`) and the STS contract audit allowlist. The credential-prefix
 * pattern guards SQL/APL admission, preview and attribute redaction, and audit validation; the
 * Authorization-header pattern guards SQL preview redaction and audit validation. The provider
 * key, JWT-prefix, PostgreSQL URL, and Sentry DSN sources are shared with the Worker redactor
 * (`services/internal-read-proxy/src/upstream.ts`) so audit validation and preview redaction
 * cannot drift. Audit validation also applies its own exact-value patterns alongside both.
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

const KILO_PAT_PREFIX = ['kilo', '_pat_'].join('');
const KILO_BOT_PREFIX = ['kilo', '_bot_'].join('');
const OPENAI_KEY_PREFIX = ['sk', '-'].join('');
const GITHUB_CLASSIC_KEY_PREFIX = ['ghp', '_'].join('');
const GITHUB_FINE_GRAINED_KEY_PREFIX = ['github', '_pat_'].join('');

/** Fixed provider key prefixes with their canonical regex sources. */
export const INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS = {
  openai: { prefix: OPENAI_KEY_PREFIX, source: `${OPENAI_KEY_PREFIX}[A-Za-z0-9_-]{16,}` },
  githubClassic: {
    prefix: GITHUB_CLASSIC_KEY_PREFIX,
    source: `${GITHUB_CLASSIC_KEY_PREFIX}[A-Za-z0-9]{20,}`,
  },
  githubFineGrained: {
    prefix: GITHUB_FINE_GRAINED_KEY_PREFIX,
    source: `${GITHUB_FINE_GRAINED_KEY_PREFIX}[A-Za-z0-9_]{20,}`,
  },
} as const;

/** Prefix of a serialized JSON Web Token header. */
export const INTERNAL_READ_PROXY_JWT_PREFIX = ['ey', 'J'].join('');

/** PostgreSQL connection string scheme prefix. */
export const INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE = [
  'postgres',
  '(?:ql)?:\\/',
  '\\/',
].join('');

/** Sentry DSN-shaped URL regex source. */
export const INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE = [
  'https?:\\/\\/',
  '[0-9a-f]+@[^/\\s]+\\/\\d+',
].join('');

/**
 * Credential-like token prefixes, provider keys, PostgreSQL connection URLs, and Sentry
 * DSN-shaped URLs. Used by SQL/APL admission, preview and attribute redaction, and audit
 * validation. Case-insensitive so upper-cased copies are still rejected.
 */
export const INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN = new RegExp(
  `${INTERNAL_READ_PROXY_TOKEN_PREFIX}|${KILO_PAT_PREFIX}|${KILO_BOT_PREFIX}|${INTERNAL_READ_PROXY_UPSTREAM_CREDENTIAL_PREFIXES.join('|')}|${INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE}|${INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE}`,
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
