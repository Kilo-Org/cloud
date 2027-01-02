import { describe, expect, it } from 'vitest';

import {
  shouldRetrySessionNotFound,
  SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
} from './spawned-not-found-retry';

describe('shouldRetrySessionNotFound', () => {
  it('retries NOT_FOUND on the first attempt of a pending-ingest open', () => {
    expect(
      shouldRetrySessionNotFound({ attempt: 0, errorCode: 'NOT_FOUND', pendingIngest: true })
    ).toBe(true);
  });

  it('retries NOT_FOUND while attempt is below the ceiling on a pending-ingest open', () => {
    for (let attempt = 0; attempt < SPAWNED_NOT_FOUND_MAX_ATTEMPTS; attempt += 1) {
      expect(
        shouldRetrySessionNotFound({ attempt, errorCode: 'NOT_FOUND', pendingIngest: true })
      ).toBe(true);
    }
  });

  it('stops retrying once the attempt count reaches the ceiling', () => {
    expect(
      shouldRetrySessionNotFound({
        attempt: SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
        errorCode: 'NOT_FOUND',
        pendingIngest: true,
      })
    ).toBe(false);
    expect(
      shouldRetrySessionNotFound({
        attempt: SPAWNED_NOT_FOUND_MAX_ATTEMPTS + 5,
        errorCode: 'NOT_FOUND',
        pendingIngest: true,
      })
    ).toBe(false);
  });

  it('does not retry NOT_FOUND on an open without a pending ingest', () => {
    for (let attempt = 0; attempt <= SPAWNED_NOT_FOUND_MAX_ATTEMPTS; attempt += 1) {
      expect(
        shouldRetrySessionNotFound({ attempt, errorCode: 'NOT_FOUND', pendingIngest: false })
      ).toBe(false);
    }
  });

  it('never retries an access denial, so the account boundary stays immediate', () => {
    for (const pendingIngest of [true, false]) {
      for (const errorCode of ['UNAUTHORIZED', 'FORBIDDEN']) {
        for (let attempt = 0; attempt <= SPAWNED_NOT_FOUND_MAX_ATTEMPTS; attempt += 1) {
          expect(shouldRetrySessionNotFound({ attempt, errorCode, pendingIngest })).toBe(false);
        }
      }
    }
  });

  it('does not retry another failure code or a missing one', () => {
    for (const pendingIngest of [true, false]) {
      expect(
        shouldRetrySessionNotFound({
          attempt: 0,
          errorCode: 'INTERNAL_SERVER_ERROR',
          pendingIngest,
        })
      ).toBe(false);
      expect(shouldRetrySessionNotFound({ attempt: 0, errorCode: undefined, pendingIngest })).toBe(
        false
      );
    }
  });
});
