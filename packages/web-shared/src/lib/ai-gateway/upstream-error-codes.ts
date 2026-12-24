/**
 * Canonical taxonomy of upstream provider error codes and statuses.
 *
 * This is a pure leaf module: it has no server-only or Node-only imports, so
 * client components importing provider helpers such as ChatGPT usage limits
 * can bundle it safely. Consumers should derive their schemas and classifiers
 * from these constants instead of repeating literals.
 */

/** Named upstream error codes shared by admission, account and limit handling. */
export const UPSTREAM_ERROR_CODES = {
  authenticationError: 'authentication_error',
  invalidApiKey: 'invalid_api_key',
  permissionError: 'permission_error',
  billingError: 'billing_error',
  insufficientQuota: 'insufficient_quota',
  billingHardLimitReached: 'billing_hard_limit_reached',
  insufficientCredits: 'insufficient_credits',
  usageLimitReached: 'usage_limit_reached',
  rateLimitExceeded: 'rate_limit_exceeded',
  rateLimitError: 'rate_limit_error',
  resourceExhausted: 'RESOURCE_EXHAUSTED',
  modelNotFound: 'model_not_found',
  overloadedError: 'overloaded_error',
  chatGptSharingUsageLimit: 'subscription_sharing_usage_limit_exceeded',
  chatGptBusinessUsageLimit: 'subscription_sharing_workplace_individual_usage_limit_exceeded',
  claudeSpendingLimit: 'linked_organization_spend_limit_reached',
  claudeBillingUnavailable: 'linked_organization_billing_unavailable',
  claudeNotBillable: 'user_profile_not_billable',
  claudeNotAuthorized: 'user_profile_billing_not_authorized',
  claudeContractSpendLimit: 'contract_spend_limit_reached',
  claudeEnforcedSpendLimit: 'enforced_spend_limit_reached',
  claudeRampLimit: 'ramp_limit_exceeded',
} as const;

/** Authentication failures on the upstream account or its API key. */
export const UPSTREAM_AUTH_ERROR_CODES = [
  UPSTREAM_ERROR_CODES.authenticationError,
  UPSTREAM_ERROR_CODES.invalidApiKey,
] as const;

/** The authentication error code shared by OpenAI and Anthropic Messages admissions. */
export const UPSTREAM_AUTHENTICATION_ERROR_CODE = UPSTREAM_AUTH_ERROR_CODES[0];

/** Permission failures on the upstream account. */
export const UPSTREAM_PERMISSION_ERROR_CODES = [UPSTREAM_ERROR_CODES.permissionError] as const;

/** Billing and quota failures on the upstream account. */
export const UPSTREAM_ACCOUNT_BILLING_ERROR_CODES = [
  UPSTREAM_ERROR_CODES.billingError,
  UPSTREAM_ERROR_CODES.insufficientQuota,
  UPSTREAM_ERROR_CODES.billingHardLimitReached,
] as const;

/** Every error code or type that classifies as an upstream account error. */
export const UPSTREAM_ACCOUNT_ERROR_CODES = [
  ...UPSTREAM_AUTH_ERROR_CODES,
  ...UPSTREAM_PERMISSION_ERROR_CODES,
  ...UPSTREAM_ACCOUNT_BILLING_ERROR_CODES,
] as const;

/** HTTP status codes, numeric and stringified, that classify an account error on `code`. */
export const UPSTREAM_ACCOUNT_ERROR_STATUS_CODES = [401, 402, 403] as const;
export const UPSTREAM_ACCOUNT_ERROR_STATUS_CODE_STRINGS = ['401', '402', '403'] as const;

/** Rate-limit error codes across OpenAI, OpenRouter, Anthropic and Google. */
export const UPSTREAM_RATE_LIMIT_CODES = [
  UPSTREAM_ERROR_CODES.rateLimitExceeded,
  UPSTREAM_ERROR_CODES.rateLimitError,
  UPSTREAM_ERROR_CODES.resourceExhausted,
] as const;

/** HTTP 429 and its stringified SSE form. */
export const UPSTREAM_RATE_LIMIT_STATUS_CODES = [429] as const;
export const UPSTREAM_RATE_LIMIT_STATUS_CODE_STRINGS = ['429'] as const;

/** Codes that identify a stream rate limit across code, type, status and error_type. */
export const UPSTREAM_STREAM_RATE_LIMIT_CODES = [
  ...UPSTREAM_RATE_LIMIT_STATUS_CODES,
  ...UPSTREAM_RATE_LIMIT_STATUS_CODE_STRINGS,
  ...UPSTREAM_RATE_LIMIT_CODES,
] as const;

/** OpenAI admission failures that are safe to fail over before billable work. */
export const UPSTREAM_OPENAI_ADMISSION_CODES = [
  UPSTREAM_ERROR_CODES.rateLimitExceeded,
  UPSTREAM_ERROR_CODES.insufficientQuota,
  UPSTREAM_ERROR_CODES.insufficientCredits,
  UPSTREAM_ERROR_CODES.billingHardLimitReached,
  UPSTREAM_ERROR_CODES.usageLimitReached,
  ...UPSTREAM_AUTH_ERROR_CODES,
  UPSTREAM_ERROR_CODES.billingError,
  UPSTREAM_ERROR_CODES.modelNotFound,
] as const;

/** HTTP-style status codes OpenRouter sends inside a standalone SSE error envelope. */
export const UPSTREAM_ROUTER_ADMISSION_STATUS_CODES = [401, 402, 429] as const;
export const UPSTREAM_ROUTER_ADMISSION_STATUS_CODE_STRINGS = ['401', '402', '429'] as const;
export const UPSTREAM_ROUTER_ADMISSION_CODES = [
  ...UPSTREAM_ROUTER_ADMISSION_STATUS_CODES,
  ...UPSTREAM_ROUTER_ADMISSION_STATUS_CODE_STRINGS,
] as const;

/** Anthropic Messages stream error types that are admission refusals. */
export const UPSTREAM_MESSAGES_AUTH_ERROR_TYPES = [
  UPSTREAM_AUTHENTICATION_ERROR_CODE,
  UPSTREAM_ERROR_CODES.overloadedError,
] as const;
export const UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES = [
  UPSTREAM_ERROR_CODES.billingError,
  UPSTREAM_ERROR_CODES.rateLimitError,
] as const;
export const UPSTREAM_MESSAGES_ADMISSION_ERROR_TYPES = [
  ...UPSTREAM_MESSAGES_AUTH_ERROR_TYPES,
  ...UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES,
] as const;

/** Anthropic Messages spend-limit details that accompany an admission refusal. */
export const UPSTREAM_MESSAGES_SPEND_LIMIT_CODES = [
  UPSTREAM_ERROR_CODES.claudeContractSpendLimit,
  UPSTREAM_ERROR_CODES.claudeEnforcedSpendLimit,
  UPSTREAM_ERROR_CODES.claudeRampLimit,
] as const;

/** ChatGPT sharing/plan limit codes. */
export const UPSTREAM_CHATGPT_SHARING_LIMIT_CODES = [
  UPSTREAM_ERROR_CODES.chatGptSharingUsageLimit,
  UPSTREAM_ERROR_CODES.chatGptBusinessUsageLimit,
] as const;

export const UPSTREAM_CHATGPT_BUSINESS_USAGE_LIMIT_CODE =
  UPSTREAM_ERROR_CODES.chatGptBusinessUsageLimit;

/** Upstream markers that mean a ChatGPT plan allowance is spent. */
export const UPSTREAM_CHATGPT_USAGE_LIMIT_MARKERS = [
  UPSTREAM_ERROR_CODES.usageLimitReached,
  UPSTREAM_ERROR_CODES.insufficientQuota,
  ...UPSTREAM_CHATGPT_SHARING_LIMIT_CODES,
] as const;

/** Claude billing refusal values read from compatibility responses. */
export const UPSTREAM_CLAUDE_BILLING_REFUSAL_CODES = {
  spendingLimit: UPSTREAM_ERROR_CODES.claudeSpendingLimit,
  billingUnavailable: UPSTREAM_ERROR_CODES.claudeBillingUnavailable,
  notBillable: UPSTREAM_ERROR_CODES.claudeNotBillable,
  notAuthorized: UPSTREAM_ERROR_CODES.claudeNotAuthorized,
  forbiddenWithoutCode: UPSTREAM_ERROR_CODES.permissionError,
  paymentRequiredWithoutCode: UPSTREAM_ERROR_CODES.billingError,
} as const;

const ACCOUNT_ERROR_STATUS_CODE_SET: ReadonlySet<unknown> = new Set([
  ...UPSTREAM_ACCOUNT_ERROR_STATUS_CODES,
  ...UPSTREAM_ACCOUNT_ERROR_STATUS_CODE_STRINGS,
]);
const ACCOUNT_ERROR_CODE_SET: ReadonlySet<unknown> = new Set(UPSTREAM_ACCOUNT_ERROR_CODES);
const AUTH_ERROR_CODE_SET: ReadonlySet<unknown> = new Set(UPSTREAM_AUTH_ERROR_CODES);
const STREAM_RATE_LIMIT_CODE_SET: ReadonlySet<unknown> = new Set(UPSTREAM_STREAM_RATE_LIMIT_CODES);

/** Fields of an upstream error payload that may carry a classification code. */
export type UpstreamErrorFields = {
  code?: unknown;
  type?: unknown;
  error_type?: unknown;
  status?: unknown;
  metadata?: Record<string, unknown> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether an error code or type names an upstream authentication failure. */
export function isUpstreamAuthErrorCode(value: unknown): boolean {
  return AUTH_ERROR_CODE_SET.has(value);
}

/** Whether an upstream stream error identifies an account-level failure. */
export function isUpstreamAccountError(error: UpstreamErrorFields): boolean {
  return (
    ACCOUNT_ERROR_STATUS_CODE_SET.has(error.code) ||
    ACCOUNT_ERROR_CODE_SET.has(error.code) ||
    ACCOUNT_ERROR_CODE_SET.has(error.type) ||
    ACCOUNT_ERROR_CODE_SET.has(error.error_type) ||
    ACCOUNT_ERROR_CODE_SET.has(error.metadata?.error_type)
  );
}

/** Whether a value is a rate-limit status or error code, numeric or stringified. */
export function isUpstreamRateLimitCode(value: unknown): boolean {
  return STREAM_RATE_LIMIT_CODE_SET.has(value);
}

/** Whether an upstream stream error identifies a rate limit that preserves sticky pins. */
export function isUpstreamStreamRateLimitError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return [error.code, error.type, error.status, error.error_type].some(isUpstreamRateLimitCode);
}
