/**
 * Runtime-neutral credential-guard patterns shared by the internal-read-proxy Worker guards
 * (`services/internal-read-proxy`) and the STS contract audit allowlist. The credential-prefix
 * pattern guards SQL/APL admission, preview and attribute redaction, and audit validation; the
 * Authorization-header pattern guards SQL preview redaction and audit validation. Audit
 * validation also applies its own exact-value patterns alongside both.
 *
 * Every distinctive credential prefix, URL-shaped credential, and exact-value provider secret
 * is declared once in the spec arrays below; admission patterns, audit allowlist checks, and
 * upstream redaction tiers are all derived from those specs.
 */
import internalReadProxyCliContract from './internal-read-proxy-cli';

/** Joins declaration parts without placing a credential-prefix literal in one token. */
const joinPrefix = (...parts: readonly string[]): string => parts.join('');
const PREFIX_KILO_PAT = joinPrefix('kilo', '_pat_');
const PREFIX_KILO_BOT = joinPrefix('kilo', '_bot_');
const PREFIX_XAAT = joinPrefix('xaa', 't-');
const PREFIX_XAPT = joinPrefix('xap', 't-');
const PREFIX_SNTRY = joinPrefix('snt', 'ry');
const PREFIX_PHX = joinPrefix('ph', 'x_');
const PREFIX_SK = joinPrefix('s', 'k-');
const PREFIX_GHP = joinPrefix('gh', 'p_');
const PREFIX_GITHUB_PAT = joinPrefix('github', '_pat_');
const JWT_HEADER_PREFIX = joinPrefix('e', 'yJ');

export type InternalReadProxyCredentialSpec = {
  /** Literal substring checked by fast-path guards; every admission/redaction match contains it. */
  readonly guardToken: string;
  /** Pattern source used for case-insensitive admission and audit-validation guards. */
  readonly admissionSource: string;
  /** Pattern source used to redact the full credential from upstream error text. */
  readonly redactionSource: string;
};

export type InternalReadProxyExactSecretSpec = InternalReadProxyCredentialSpec & {
  /** Redaction tier grouping so upstream keeps its original pass ordering. */
  readonly redactionGroup: 'provider-api-key' | 'provider-git-token';
};

/**
 * Distinctive credential prefixes, declared once. The internal-read-proxy token prefix itself
 * comes from the CLI contract so the mint format, guards, scripts, and redaction stay aligned.
 */
export const INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_SPECS = [
  {
    guardToken: internalReadProxyCliContract.tokenPrefix,
    admissionSource: internalReadProxyCliContract.tokenPrefix,
    redactionSource: `${internalReadProxyCliContract.tokenPrefix}[a-z0-9-]+_[A-Za-z0-9_-]+`,
  },
  {
    guardToken: PREFIX_KILO_PAT,
    admissionSource: PREFIX_KILO_PAT,
    redactionSource: `${PREFIX_KILO_PAT}[A-Za-z0-9_-]+`,
  },
  {
    guardToken: PREFIX_KILO_BOT,
    admissionSource: PREFIX_KILO_BOT,
    redactionSource: `${PREFIX_KILO_BOT}[A-Za-z0-9_-]+`,
  },
  {
    guardToken: PREFIX_XAAT,
    admissionSource: PREFIX_XAAT,
    redactionSource: `${PREFIX_XAAT}[A-Za-z0-9_-]+`,
  },
  {
    guardToken: PREFIX_XAPT,
    admissionSource: PREFIX_XAPT,
    redactionSource: `${PREFIX_XAPT}[A-Za-z0-9_-]+`,
  },
  {
    guardToken: PREFIX_SNTRY,
    admissionSource: `${PREFIX_SNTRY}[su]_`,
    redactionSource: `${PREFIX_SNTRY}[su]_[A-Za-z0-9_+/=-]+`,
  },
  {
    guardToken: PREFIX_PHX,
    admissionSource: PREFIX_PHX,
    redactionSource: `${PREFIX_PHX}[A-Za-z0-9_-]+`,
  },
] as const satisfies readonly InternalReadProxyCredentialSpec[];

/** URL-shaped credentials: PostgreSQL connection URLs and Sentry DSNs. */
export const INTERNAL_READ_PROXY_URL_CREDENTIAL_SPECS = [
  {
    guardToken: '://',
    admissionSource: 'postgres(?:ql)?://',
    redactionSource: 'postgres(?:ql)?://[^\\s\'"]+',
  },
  {
    guardToken: '://',
    admissionSource: 'https?://[0-9a-f]+@[^/\\s]+/\\d+',
    redactionSource: 'https?://[0-9a-f]+@[^/\\s]+/\\d+',
  },
] as const satisfies readonly InternalReadProxyCredentialSpec[];

/** Exact-value provider secrets checked by the audit allowlist and upstream redaction. */
export const INTERNAL_READ_PROXY_EXACT_SECRET_SPECS = [
  {
    guardToken: PREFIX_SK,
    admissionSource: `(?<![A-Za-z])${PREFIX_SK}[A-Za-z0-9_-]{16,}`,
    redactionSource: `${PREFIX_SK}[A-Za-z0-9_-]{16,}`,
    redactionGroup: 'provider-api-key',
  },
  {
    guardToken: PREFIX_GHP,
    admissionSource: `(?<![A-Za-z])${PREFIX_GHP}[A-Za-z0-9]{20,}`,
    redactionSource: `${PREFIX_GHP}[A-Za-z0-9]{20,}`,
    redactionGroup: 'provider-git-token',
  },
  {
    guardToken: PREFIX_GITHUB_PAT,
    admissionSource: `(?<![A-Za-z])${PREFIX_GITHUB_PAT}[A-Za-z0-9_]{20,}`,
    redactionSource: `${PREFIX_GITHUB_PAT}[A-Za-z0-9_]{20,}`,
    redactionGroup: 'provider-git-token',
  },
] as const satisfies readonly InternalReadProxyExactSecretSpec[];

/** JWTs are matched by the audit allowlist and redacted separately with a linear-time scanner. */
const INTERNAL_READ_PROXY_JWT_SECRET_SOURCE = `(?<![A-Za-z0-9])${JWT_HEADER_PREFIX}[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}\\.`;

function admissionPattern(specs: readonly InternalReadProxyCredentialSpec[]): RegExp {
  return new RegExp(specs.map(spec => spec.admissionSource).join('|'), 'i');
}

/**
 * Credential-like token prefixes, PostgreSQL connection URLs, and Sentry DSN-shaped URLs.
 * Used by SQL/APL admission, preview and attribute redaction, and audit validation.
 * Case-insensitive so upper-cased copies are still rejected. Never global so repeated `.test()`
 * calls stay stateless.
 */
export const INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_PATTERN = admissionPattern([
  ...INTERNAL_READ_PROXY_CREDENTIAL_PREFIX_SPECS,
  ...INTERNAL_READ_PROXY_URL_CREDENTIAL_SPECS,
]);

/**
 * Case-sensitive exact-value provider secrets and JWT headers checked by the audit allowlist.
 * Never global so repeated `.test()` calls stay stateless.
 */
export const INTERNAL_READ_PROXY_AUDIT_EXACT_SECRET_PATTERN = new RegExp(
  `${INTERNAL_READ_PROXY_EXACT_SECRET_SPECS.map(spec => spec.admissionSource).join('|')}|${INTERNAL_READ_PROXY_JWT_SECRET_SOURCE}`
);

/**
 * Pasted Authorization header guard used by SQL preview redaction and audit validation (SQL/APL
 * admission checks only the credential-prefix pattern). Requires a non-operator 6+ char
 * credential token and excludes SQL keywords so valid SQL array slices such as
 * `arr[t$authorization:basic + 1]` pass while pasted `Authorization: Bearer/Basic` headers fail.
 * Never global so repeated `.test()` calls stay stateless.
 */
export const INTERNAL_READ_PROXY_AUTH_HEADER_PATTERN =
  /(?<![.$\w])authorization\s*:\s*(?:bearer|basic)\s+(?!(?:and|or|is|in|as|from|where|then|else|end|null|true|false|collate)(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9][A-Za-z0-9._~+/=-]{5,}/i;
