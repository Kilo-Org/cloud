import { describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import {
  classifyProviderHttpStatus,
  classifyProviderReviewError,
  classifyProviderStatusError,
  classifyProviderTrpcErrorCode,
  extractProviderHttpStatus,
  providerReviewErrorToTrpcError,
} from './error-mapping';
import {
  ProviderApiStatusError,
  ProviderReviewError,
  type ProviderReviewErrorKind,
} from '@kilocode/app-shared/provider-review';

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

describe('classifyProviderStatusError', () => {
  const statusMessages: Record<ProviderReviewErrorKind, string> = {
    not_found: 'Not found.',
    reconnect: 'Reconnect.',
    forbidden: 'Forbidden.',
    stale_head: 'Stale head.',
    bad_request: 'Bad request.',
    too_large: 'Too large.',
    retryable: 'Retry.',
  };

  it('uses the retryable copy for transient statuses and unexpected copy for other retryable statuses', () => {
    expect(
      classifyProviderStatusError({
        status: 429,
        unexpectedMessage: 'Unexpected.',
        statusMessages,
      })
    ).toEqual({ kind: 'retryable', message: 'Retry.' });
    expect(
      classifyProviderStatusError({
        status: 503,
        unexpectedMessage: 'Unexpected.',
        statusMessages,
      })
    ).toEqual({ kind: 'retryable', message: 'Retry.' });
    expect(
      classifyProviderStatusError({
        status: 418,
        unexpectedMessage: 'Unexpected.',
        statusMessages,
      })
    ).toEqual({ kind: 'retryable', message: 'Unexpected.' });
    expect(
      classifyProviderStatusError({
        status: 403,
        unexpectedMessage: 'Unexpected.',
        statusMessages,
      })
    ).toEqual({ kind: 'forbidden', message: 'Forbidden.' });
  });
});

describe('classifyProviderReviewError', () => {
  class TestReviewError extends ProviderReviewError {
    constructor(kind: ProviderReviewError['kind'], message: string) {
      super(kind, message);
      this.name = 'TestReviewError';
    }
  }
  class TestApiStatusError extends ProviderApiStatusError {
    constructor(status: number, message: string) {
      super(status, message);
      this.name = 'TestApiStatusError';
    }
  }
  class OtherApiStatusError extends ProviderApiStatusError {}

  const trpcMessages: Record<ProviderReviewErrorKind, string> = {
    not_found: 'Not found.',
    reconnect: 'Reconnect.',
    forbidden: 'Unexpected.',
    stale_head: 'Unexpected.',
    bad_request: 'Unexpected.',
    too_large: 'Unexpected.',
    retryable: 'Could not resolve credentials.',
  };

  function classify(error: unknown) {
    return classifyProviderReviewError({
      error,
      unexpectedMessage: 'Unexpected.',
      serviceUnavailableMessage: 'Credentials unavailable.',
      networkFailureMessage: 'Could not reach provider.',
      trpcMessages,
      isReviewError: (candidate): candidate is TestReviewError =>
        candidate instanceof TestReviewError,
      apiStatusErrorClass: TestApiStatusError,
      classifyStatus: status => {
        const kind = classifyProviderHttpStatus(status);
        return new TestReviewError(
          kind,
          kind === 'retryable' && status >= 500 ? 'Retry.' : 'Unexpected.'
        );
      },
      createError: (kind, message) => new TestReviewError(kind, message),
      logPrefix: '[provider-review] Unclassified failure:',
    });
  }

  it('preserves existing review errors', () => {
    const error = new TestReviewError('forbidden', 'Forbidden.');
    expect(classify(error)).toBe(error);
  });

  it('maps credential-broker TRPC errors and the service-unavailable copy', () => {
    expect(classify(new TRPCError({ code: 'NOT_FOUND' })).kind).toBe('not_found');
    expect(classify(new TRPCError({ code: 'UNAUTHORIZED' })).kind).toBe('reconnect');
    expect(classify(new TRPCError({ code: 'NOT_FOUND' })).message).toBe('Not found.');
    const unavailable = classify(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }));
    expect(unavailable.kind).toBe('retryable');
    expect(unavailable.message).toBe('Credentials unavailable.');
  });

  it('only classifies the provider status error class', () => {
    expect(classify(new TestApiStatusError(503, 'failed')).message).toBe('Retry.');
    const other = classify(new OtherApiStatusError(503, 'failed'));
    expect(other.kind).toBe('retryable');
    expect(other.message).toBe('Unexpected.');
  });

  it('extracts trailing HTTP statuses and detects network failures', () => {
    expect(classify(new Error('provider GET failed: 503')).message).toBe('Retry.');
    expect(classify(new Error('provider GET failed: 403')).message).toBe('Unexpected.');
    const network = classify(new Error('fetch failed'));
    expect(network.kind).toBe('retryable');
    expect(network.message).toBe('Could not reach provider.');
    const unknown = classify(new Error('unknown'));
    expect(unknown.kind).toBe('retryable');
    expect(unknown.message).toBe('Unexpected.');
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
