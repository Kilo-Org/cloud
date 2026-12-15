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
  constructor(readonly code: AwsSetupErrorCode) {
    super(AWS_SETUP_ERRORS[code]);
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

/** The AWS error code an `AwsRequestError` carries, for one diagnostic field. */
export function awsRequestCode(error: unknown): string | undefined {
  return error instanceof AwsRequestError ? error.code : undefined;
}

/** The EC2 client validates a successful response with this status, after the instance exists. */
const EC2_POST_RESPONSE_CHECK_STATUS = 422;

/**
 * AWS answered with a rejection, so the request created nothing. A transport failure (status 0) and
 * a server error (5xx) stay unknown, because the resource may exist.
 */
export function awsEc2RequestRejected(error: unknown): boolean {
  if (!(error instanceof AwsRequestError)) return false;
  if (error.status < 400 || error.status >= 500) return false;
  return error.status !== EC2_POST_RESPONSE_CHECK_STATUS;
}
