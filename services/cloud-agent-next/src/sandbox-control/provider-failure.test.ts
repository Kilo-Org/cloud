import { SecretUnavailableError } from '@kilocode/secrets-client';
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

  it('classifies permanent creation and stopped sandboxes', () => {
    expect(providerFailureReason(new ProviderCreationError('invalid_configuration'))).toBe(
      'invalid_configuration'
    );
    expect(providerFailureReason(new ProviderStoppedError())).toBe('sandbox_lost');
    expect(providerFailureReason(new Error('unknown'))).toBeUndefined();
  });
});
