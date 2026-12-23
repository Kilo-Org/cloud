import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { describe, expect, it } from 'vitest';
import { awsEc2RequestRejected, awsEc2RetryableRejection } from './aws-errors.js';

describe('awsEc2RetryableRejection', () => {
  it.each([
    'InsufficientAddressCapacity',
    'InsufficientCapacity',
    'InsufficientCapacityOnHost',
    'InsufficientHostCapacity',
    'InsufficientInstanceCapacity',
    'InsufficientReservedInstanceCapacity',
    'InsufficientReservedInstancesCapacity',
    'InsufficientVolumeCapacity',
  ])('retries a capacity response regardless of status (%s)', code => {
    expect(awsEc2RetryableRejection(new AwsRequestError(400, code))).toBe(true);
    expect(awsEc2RetryableRejection(new AwsRequestError(503, code))).toBe(true);
  });

  it.each([
    new AwsRequestError(429, 'RequestLimitExceeded'),
    new AwsRequestError(400, 'RequestLimitExceeded'),
    new AwsRequestError(400, 'Throttling'),
    new AwsRequestError(400, 'ThrottlingException'),
    new AwsRequestError(429, 'ServiceUnavailable'),
  ])('retries a throttling rejection (%s)', error => {
    expect(awsEc2RetryableRejection(error)).toBe(true);
  });

  it.each([
    new AwsRequestError(403, 'UnauthorizedOperation'),
    new AwsRequestError(400, 'InvalidParameterValue'),
    new AwsRequestError(422, 'Ec2ImageIdentityMismatch'),
    new AwsRequestError(408, 'ProxyTimeout'),
    new AwsRequestError(500, 'ServiceUnavailable'),
    new AwsRequestError(503, 'ServiceUnavailable'),
    new AwsRequestError(0, 'TransportError'),
    new Error('network reset'),
  ])('does not classify a permanent or uncertain failure as retryable (%s)', error => {
    expect(awsEc2RetryableRejection(error)).toBe(false);
  });

  it('treats a 400 capacity response as a definitive rejection', () => {
    const error = new AwsRequestError(400, 'InsufficientInstanceCapacity');
    expect(awsEc2RequestRejected(error)).toBe(true);
    expect(awsEc2RetryableRejection(error)).toBe(true);
  });
});
