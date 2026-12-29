import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { AWS_SETUP_ERRORS, type AwsSetupErrorCode } from '@kilocode/worker-utils/aws-onboarding';

export class ByocAwsProviderError extends Error {
  /** A retryable error means the same create can succeed later; nothing about the config is wrong. */
  readonly retryable: boolean;

  constructor(
    readonly reason:
      | 'byoc_credential_missing'
      | 'byoc_aws_not_ready'
      | 'byoc_aws_forbidden'
      | 'byoc_aws_stack_outdated'
      | 'byoc_aws_stack_unavailable'
      | 'byoc_aws_connection_changed',
    options: { retryable?: boolean } = {}
  ) {
    super(reason);
    this.name = 'ByocAwsProviderError';
    this.retryable = options.retryable ?? false;
  }
}

export class AwsSetupError extends Error {
  constructor(
    readonly code: AwsSetupErrorCode,
    options?: ErrorOptions
  ) {
    super(AWS_SETUP_ERRORS[code], options);
    this.name = 'AwsSetupError';
  }
}

/**
 * EC2 account quotas: the create cannot succeed until the account frees resources or raises the
 * quota, so the route fails at once instead of spending its create retry. Capacity errors such as
 * `InsufficientInstanceCapacity` belong to an availability zone and stay retryable. The error code
 * decides, not the HTTP status.
 */
const EC2_ACCOUNT_QUOTA_CODES: ReadonlySet<string> = new Set([
  'AddressLimitExceeded',
  'InstanceLimitExceeded',
  'MaxSpotInstanceCountExceeded',
  'VcpuLimitExceeded',
  'VolumeLimitExceeded',
]);

export function awsEc2QuotaExceeded(error: unknown): boolean {
  return error instanceof AwsRequestError && EC2_ACCOUNT_QUOTA_CODES.has(error.code);
}

/**
 * A transient request error may succeed on the next attempt: a transport failure (status 0),
 * throttling (429), or a server error (5xx).
 */
export function isTransientAwsRequestError(error: unknown): boolean {
  return (
    error instanceof AwsRequestError &&
    (error.status === 0 || error.status === 429 || error.status >= 500)
  );
}

/** The AWS error code an `AwsRequestError` carries, for one diagnostic field. */
export function awsRequestCode(error: unknown): string | undefined {
  return error instanceof AwsRequestError ? error.code : undefined;
}

/**
 * Capacity responses are tied to an availability zone or host, so they stay retryable regardless
 * of HTTP status (AWS answers some with 400 and others with 503).
 */
const EC2_CAPACITY_RESPONSE_CODES: ReadonlySet<string> = new Set([
  'InsufficientAddressCapacity',
  'InsufficientCapacity',
  'InsufficientCapacityOnHost',
  'InsufficientHostCapacity',
  'InsufficientInstanceCapacity',
  'InsufficientReservedInstanceCapacity',
  'InsufficientReservedInstancesCapacity',
  'InsufficientVolumeCapacity',
]);

/** Throttling codes are definitive rejections with no resource created, and stay retryable. */
const EC2_THROTTLING_REJECTION_CODES: ReadonlySet<string> = new Set([
  'RequestLimitExceeded',
  'Throttling',
]);

/**
 * EC2 answers these launch errors with no instance created, but with a 5xx status (for example
 * `InsufficientInstanceCapacity` returns 503). The code decides, so the cleanup confirms at once
 * and a capacity or throttling error keeps the bounded create retry.
 */
const EC2_DEFINITIVE_REJECTION_CODES: ReadonlySet<string> = new Set([
  ...EC2_CAPACITY_RESPONSE_CODES,
  ...EC2_THROTTLING_REJECTION_CODES,
]);

/** The EC2 client validates a successful response with this status, after the instance exists. */
const EC2_POST_RESPONSE_CHECK_STATUS = 422;
/** A front-door timeout may arrive after the request reached AWS, so it stays unknown. */
const EC2_PROXY_TIMEOUT_STATUS = 408;

/**
 * AWS answered with a rejection, so the request created nothing. A transport failure (status 0),
 * a generic server error (5xx) and a proxy timeout stay unknown, because the resource may exist.
 */
export function awsEc2RequestRejected(error: unknown): boolean {
  if (!(error instanceof AwsRequestError)) return false;
  if (EC2_DEFINITIVE_REJECTION_CODES.has(error.code)) return true;
  if (error.status < 400 || error.status >= 500) return false;
  return (
    error.status !== EC2_POST_RESPONSE_CHECK_STATUS && error.status !== EC2_PROXY_TIMEOUT_STATUS
  );
}

/**
 * A definitive rejection that may succeed on a later attempt: throttling (429 or a throttling
 * error code) or a capacity response. Permanent rejections such as 400 validation errors and
 * 403 authorization errors are not retryable.
 */
export function awsEc2RetryableRejection(error: unknown): boolean {
  if (!(error instanceof AwsRequestError) || !awsEc2RequestRejected(error)) return false;
  return (
    isTransientAwsRequestError(error) ||
    EC2_CAPACITY_RESPONSE_CODES.has(error.code) ||
    EC2_THROTTLING_REJECTION_CODES.has(error.code) ||
    /throttl/i.test(error.code)
  );
}
