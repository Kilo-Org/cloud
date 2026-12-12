import { describe, expect, it } from '@jest/globals';
import { retryableServiceCredentialFailure } from './service-credential-failure';
import { ServiceSenderCredentialError } from './service-sender-auth';

describe('retryableServiceCredentialFailure', () => {
  it('returns the failure an unavailable mint leaves', () => {
    const error = new ServiceSenderCredentialError({ kind: 'unavailable', reason: 'unavailable' });

    expect(retryableServiceCredentialFailure(error)).toEqual({
      kind: 'unavailable',
      reason: 'unavailable',
    });
  });

  it('finds the failure behind a transport or tRPC client error', () => {
    const credential = new ServiceSenderCredentialError({
      kind: 'unavailable',
      reason: 'mint_failed',
    });

    expect(
      retryableServiceCredentialFailure(new Error('tRPC client error', { cause: credential }))
    ).toEqual({ kind: 'unavailable', reason: 'mint_failed' });
  });

  it('returns undefined for a refused configuration', () => {
    const error = new ServiceSenderCredentialError({ kind: 'refused', reason: 'invalid_auth' });

    expect(retryableServiceCredentialFailure(error)).toBeUndefined();
    expect(
      retryableServiceCredentialFailure(new Error('wrapped', { cause: error }))
    ).toBeUndefined();
  });

  it('returns undefined for an unrelated error and for a cycle', () => {
    const unrelated = new Error('fixture');
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    first.cause = second;

    expect(retryableServiceCredentialFailure(unrelated)).toBeUndefined();
    expect(retryableServiceCredentialFailure(first)).toBeUndefined();
  });
});
