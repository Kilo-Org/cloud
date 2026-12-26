import { describe, expect, it } from 'vitest';

import {
  classifyPrReviewMutationError,
  classifyPrReviewQueryState,
  resolvePrReviewQueryFailure,
} from './classify-pr-review-query-state';

function makeTrpcError(code: string): unknown {
  // Mirrors the shape tRPC v11 surfaces on a thrown TRPCClientError from
  // a query: `data.code` is the canonical TRPC_ERROR_CODE_KEY.
  return { data: { code } };
}

function makeNestedTrpcError(code: string): unknown {
  // Some helpers wrap the shape under `shape.data.code`. The classifier
  // must accept both forms so a future tRPC upgrade can't silently
  // route every error to the retryable branch.
  return { shape: { data: { code } } };
}

function makeTopLevelTrpcError(code: string): unknown {
  return { code };
}

function makeTrpcErrorWithMessage(code: string, message: string): unknown {
  return { data: { code, message } };
}

describe('classifyPrReviewQueryState', () => {
  it('classifies PRECONDITION_FAILED as a reconnect state (no retry, reconnect CTA)', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('PRECONDITION_FAILED'))).toEqual({
      kind: 'reconnect',
    });
  });

  it('classifies NOT_FOUND as a not-found empty state (no retry, install-CTA only)', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('NOT_FOUND'))).toEqual({
      kind: 'not-found',
    });
  });

  it('classifies FORBIDDEN as a permanent permission error (no CTA, no retry)', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('FORBIDDEN'))).toEqual({
      kind: 'permission',
    });
  });

  it('classifies UNAUTHORIZED as a reconnect state (revoked connection, reconnect CTA)', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('UNAUTHORIZED'))).toEqual({
      kind: 'reconnect',
    });
  });

  it('classifies BAD_GATEWAY as a service-unavailable state (retryable gateway failure, retry)', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('BAD_GATEWAY'))).toEqual({
      kind: 'service-unavailable',
    });
  });

  it('reads the code from the nested shape.data.code form too', () => {
    expect(classifyPrReviewQueryState(makeNestedTrpcError('NOT_FOUND'))).toEqual({
      kind: 'not-found',
    });
    expect(classifyPrReviewQueryState(makeNestedTrpcError('PRECONDITION_FAILED'))).toEqual({
      kind: 'reconnect',
    });
  });

  it('reads the code from a top-level `code` field', () => {
    expect(classifyPrReviewQueryState(makeTopLevelTrpcError('FORBIDDEN'))).toEqual({
      kind: 'permission',
    });
  });

  // D5: an error with no tRPC code never reached the server, so the inbox said
  // "Something went wrong on our end" for a missing network. The connection
  // now owns that case, with its own copy and the Retry that fixes it.
  it('names the connection for an error that reached no server', () => {
    expect(classifyPrReviewQueryState(new Error('network down'))).toEqual({ kind: 'offline' });
    expect(classifyPrReviewQueryState('string error')).toEqual({ kind: 'offline' });
    expect(classifyPrReviewQueryState(null)).toEqual({ kind: 'offline' });
    expect(classifyPrReviewQueryState(undefined)).toEqual({ kind: 'offline' });
    // The device shape: tRPC wraps a failed fetch in a TRPCClientError whose
    // `data` carries no code, so it IS a tRPC error and still reached no
    // server. Reading only "not a tRPC error" left the server copy on screen
    // for a missing network (offline force state, iOS simulator).
    expect(classifyPrReviewQueryState({ name: 'TRPCClientError' })).toEqual({ kind: 'offline' });
  });

  // The app's own control-plane deadline rejects with no code and no status,
  // but the server was reachable: it is a retry, not the connection.
  it('classifies a client-side deadline as retryable, not offline', () => {
    expect(classifyPrReviewQueryState({ name: 'RequestDeadlineError' })).toEqual({
      kind: 'retryable',
    });
  });

  it('falls back to retryable for tRPC 5xx-class codes', () => {
    expect(classifyPrReviewQueryState(makeTrpcError('INTERNAL_SERVER_ERROR'))).toEqual({
      kind: 'retryable',
    });
    expect(classifyPrReviewQueryState(makeTrpcError('TIMEOUT'))).toEqual({ kind: 'retryable' });
  });
});

describe('resolvePrReviewQueryFailure', () => {
  it('keeps cached data for recoverable failures', () => {
    for (const error of [
      makeTrpcError('INTERNAL_SERVER_ERROR'),
      makeTrpcError('BAD_GATEWAY'),
      new Error('network down'),
    ]) {
      expect(resolvePrReviewQueryFailure(error, true)).toMatchObject({
        keepsCachedData: true,
        loadFailed: false,
      });
    }
  });

  it('treats recoverable failures without cached data as load failures', () => {
    for (const error of [
      makeTrpcError('INTERNAL_SERVER_ERROR'),
      makeTrpcError('BAD_GATEWAY'),
      new Error('network down'),
    ]) {
      expect(resolvePrReviewQueryFailure(error, false)).toMatchObject({
        keepsCachedData: true,
        loadFailed: true,
      });
    }
  });

  it('treats terminal failures as load failures even with cached data', () => {
    for (const error of [
      makeTrpcError('NOT_FOUND'),
      makeTrpcError('FORBIDDEN'),
      makeTrpcError('PRECONDITION_FAILED'),
      makeTrpcError('UNAUTHORIZED'),
    ]) {
      expect(resolvePrReviewQueryFailure(error, true)).toMatchObject({
        keepsCachedData: false,
        loadFailed: true,
      });
    }
  });
});

describe('classifyPrReviewMutationError', () => {
  it('classifies FORBIDDEN as a terminal permission error', () => {
    expect(classifyPrReviewMutationError(makeTrpcError('FORBIDDEN'))).toEqual({
      kind: 'forbidden',
      message: 'Forbidden',
    });
  });

  it('classifies UNAUTHORIZED as a reconnect state', () => {
    expect(classifyPrReviewMutationError(makeTrpcError('UNAUTHORIZED'))).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired',
    });
  });

  it('classifies PRECONDITION_FAILED as a reconnect state', () => {
    expect(classifyPrReviewMutationError(makeTrpcError('PRECONDITION_FAILED'))).toEqual({
      kind: 'reconnect',
      message: 'GitHub connection expired',
    });
  });

  it('classifies PRECONDITION_FAILED with terms_required as a terms-required state', () => {
    expect(
      classifyPrReviewMutationError(
        makeTrpcErrorWithMessage('PRECONDITION_FAILED', 'terms_required')
      )
    ).toEqual({ kind: 'terms-required', message: 'terms_required' });
  });

  it('keeps other PRECONDITION_FAILED messages as reconnect', () => {
    expect(
      classifyPrReviewMutationError(makeTrpcErrorWithMessage('PRECONDITION_FAILED', 'revoked'))
    ).toEqual({ kind: 'reconnect', message: 'GitHub connection expired' });
  });

  it('falls back to retryable for unknown / non-tRPC errors', () => {
    expect(classifyPrReviewMutationError(new Error('network down'))).toEqual({ kind: 'retryable' });
    expect(classifyPrReviewMutationError('string error')).toEqual({ kind: 'retryable' });
  });
});
