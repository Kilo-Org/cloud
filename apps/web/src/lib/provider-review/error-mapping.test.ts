import { describe, expect, it } from '@jest/globals';
import {
  classifyProviderHttpStatus,
  classifyProviderTrpcErrorCode,
  extractProviderHttpStatus,
  providerReviewErrorToTrpcError,
} from './error-mapping';
import { ProviderReviewError } from '@kilocode/app-shared/provider-review';

describe('classifyProviderHttpStatus', () => {
  it('maps every status bucket to one canonical review error kind', () => {
    expect(classifyProviderHttpStatus(404)).toBe('not_found');
    expect(classifyProviderHttpStatus(401)).toBe('reconnect');
    expect(classifyProviderHttpStatus(403)).toBe('forbidden');
    expect(classifyProviderHttpStatus(409)).toBe('stale_head');
    expect(classifyProviderHttpStatus(400)).toBe('bad_request');
    expect(classifyProviderHttpStatus(405)).toBe('bad_request');
    expect(classifyProviderHttpStatus(422)).toBe('bad_request');
    expect(classifyProviderHttpStatus(429)).toBe('retryable');
    expect(classifyProviderHttpStatus(500)).toBe('retryable');
    expect(classifyProviderHttpStatus(503)).toBe('retryable');
    expect(classifyProviderHttpStatus(418)).toBe('retryable');
  });
});

describe('classifyProviderTrpcErrorCode', () => {
  it('maps credential-broker error codes to one canonical review error kind', () => {
    expect(classifyProviderTrpcErrorCode('NOT_FOUND')).toBe('not_found');
    expect(classifyProviderTrpcErrorCode('UNAUTHORIZED')).toBe('reconnect');
    expect(classifyProviderTrpcErrorCode('SERVICE_UNAVAILABLE')).toBe('retryable');
    expect(classifyProviderTrpcErrorCode('INTERNAL_SERVER_ERROR')).toBe('retryable');
    expect(classifyProviderTrpcErrorCode('BAD_REQUEST')).toBe('retryable');
  });
});

describe('extractProviderHttpStatus', () => {
  it('reads only a trailing status code from transport messages', () => {
    expect(extractProviderHttpStatus('GitLab MR fetch failed: 403')).toBe(403);
    expect(extractProviderHttpStatus('Bitbucket GET failed: 404')).toBe(404);
    expect(extractProviderHttpStatus('fetch failed')).toBeNull();
    expect(extractProviderHttpStatus('failed: unknown')).toBeNull();
  });
});

describe('providerReviewErrorToTrpcError', () => {
  it('preserves the router error code mapping', () => {
    expect(
      providerReviewErrorToTrpcError(new ProviderReviewError('reconnect', 'Reconnect.')).code
    ).toBe('PRECONDITION_FAILED');
    expect(
      providerReviewErrorToTrpcError(new ProviderReviewError('retryable', 'Retry.')).code
    ).toBe('BAD_GATEWAY');
    expect(
      providerReviewErrorToTrpcError(new ProviderReviewError('too_large', 'Too large.')).code
    ).toBe('PAYLOAD_TOO_LARGE');
  });
});
