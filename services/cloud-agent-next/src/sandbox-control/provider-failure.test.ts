import { SecretUnavailableError } from '@kilocode/secrets-client';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { describe, expect, it } from 'vitest';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { ProviderLifecycleError, providerFailureReason } from './provider-failure.js';
import { ProviderCreationError, ProviderStoppedError } from './provider.js';

describe('providerFailureReason', () => {
  it('fails a create fast when the BYOC configuration is missing or invalid', () => {
    expect(providerFailureReason(new ByocAwsProviderError('byoc_aws_not_ready'))).toBe(
      'byoc_aws_not_ready'
    );
  });

  it('leaves a transient BYOC connection lookup retryable', () => {
    expect(
      providerFailureReason(new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true }))
    ).toBeUndefined();
    expect(
      providerFailureReason(new ByocAwsProviderError('byoc_aws_not_ready', { retryable: false }))
    ).toBe('byoc_aws_not_ready');
  });

  it('leaves a transient secret broker outage retryable', () => {
    expect(providerFailureReason(new SecretUnavailableError('unavailable'))).toBeUndefined();
  });

  it('keeps a provider role or stack reason for its own classification', () => {
    expect(providerFailureReason(new ByocAwsProviderError('byoc_aws_forbidden'))).toBeUndefined();
    expect(providerFailureReason(new ProviderLifecycleError('byoc_aws_stack_outdated'))).toBe(
      'byoc_aws_stack_outdated'
    );
  });

  it('defines creation errors directly without a sandbox failure classification', () => {
    const error = new ProviderCreationError('invalid_configuration');
    expect(error).toBeInstanceOf(Error);
    expect(Object.getPrototypeOf(error)).toBe(ProviderCreationError.prototype);
    expect(Object.getPrototypeOf(ProviderCreationError.prototype)).toBe(Error.prototype);
    expect('failure' in error).toBe(false);
    expect(error.name).toBe('ProviderCreationError');
    expect(error.message).toBe('Sandbox configuration is invalid or unsupported');
    expect(error.permanentReason).toBe('invalid_configuration');
  });

  it('classifies permanent creation and stopped sandboxes', () => {
    expect(providerFailureReason(new ProviderCreationError('invalid_configuration'))).toBe(
      'invalid_configuration'
    );
    expect(providerFailureReason(new ProviderStoppedError())).toBe('sandbox_lost');
    expect(providerFailureReason(new Error('unknown'))).toBeUndefined();
  });

  it('fails an EC2 account quota at once and keeps a capacity error on the retry', () => {
    for (const code of [
      'VolumeLimitExceeded',
      'VcpuLimitExceeded',
      'InstanceLimitExceeded',
      'AddressLimitExceeded',
      'MaxSpotInstanceCountExceeded',
    ]) {
      expect(providerFailureReason(new AwsRequestError(400, code))).toBe('byoc_aws_quota_exceeded');
    }
    expect(
      providerFailureReason(new AwsRequestError(400, 'InsufficientInstanceCapacity'))
    ).toBeUndefined();
    expect(providerFailureReason(new AwsRequestError(503, 'ServiceUnavailable'))).toBeUndefined();
    expect(providerFailureReason(new AwsRequestError(0, 'TransportError'))).toBeUndefined();
  });
});
