import { describe, expect, it } from 'vitest';

import { isRequestDeadlineError } from '@/lib/telemetry/abort-classification';

function deadlineError(): Error {
  const error = new Error('Request timed out after 15000ms');
  error.name = 'RequestDeadlineError';
  return error;
}

describe('isRequestDeadlineError', () => {
  it('matches a top-level RequestDeadlineError by name', () => {
    expect(isRequestDeadlineError(deadlineError())).toBe(true);
  });

  it('matches a plain named object, regardless of Error identity', () => {
    expect(isRequestDeadlineError({ name: 'RequestDeadlineError' })).toBe(true);
  });

  it('matches a deadline wrapped in a cause chain', () => {
    expect(isRequestDeadlineError(new Error('outer', { cause: deadlineError() }))).toBe(true);
  });

  it('matches a deadline nested several causes deep', () => {
    const nested = new Error('a', {
      cause: new Error('b', { cause: new Error('c', { cause: deadlineError() }) }),
    });
    expect(isRequestDeadlineError(nested)).toBe(true);
  });

  it('walks non-Error cause holders too', () => {
    expect(isRequestDeadlineError({ cause: { cause: { name: 'RequestDeadlineError' } } })).toBe(
      true
    );
  });

  it('stops at the bounded cause depth', () => {
    let error: unknown = deadlineError();
    for (let depth = 0; depth < 5; depth += 1) {
      error = new Error(`wrapper ${depth}`, { cause: error });
    }
    expect(isRequestDeadlineError(error)).toBe(false);
  });

  it('terminates on cyclic cause chains', () => {
    const error = new Error('cycle');
    (error as Error & { cause?: unknown }).cause = error;
    expect(isRequestDeadlineError(error)).toBe(false);
  });

  it('returns false for unrelated and non-object values without throwing', () => {
    expect(isRequestDeadlineError(new Error('plain'))).toBe(false);
    expect(isRequestDeadlineError({ name: 'TypeError' })).toBe(false);
    expect(isRequestDeadlineError(null)).toBe(false);
    expect(isRequestDeadlineError(undefined)).toBe(false);
    expect(isRequestDeadlineError('RequestDeadlineError')).toBe(false);
    expect(
      isRequestDeadlineError({
        get name(): string {
          throw new Error('getter');
        },
      })
    ).toBe(false);
  });
});
