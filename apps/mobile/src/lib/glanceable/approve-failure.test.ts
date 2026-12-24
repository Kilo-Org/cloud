import { describe, expect, it, vi } from 'vitest';

/** Mirrors the real class: the suite replaces the module, so `instanceof` here is the SUT's. */
class StreamTicketHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
  }
}

vi.mock('@/lib/cloud-agent-stream-ticket', () => ({ StreamTicketHttpError }));

const { classifyApproveFailure, classifyUnauthorized, isUnauthorizedApproveError } =
  await import('./approve-failure');

function withCode(code: string): Error {
  return Object.assign(new Error(code), { data: { code } });
}

describe('isUnauthorizedApproveError', () => {
  it('recognizes a 401 stream-ticket refusal', () => {
    expect(isUnauthorizedApproveError(new StreamTicketHttpError(401, 'Unauthorized'))).toBe(true);
  });

  it('recognizes an UNAUTHORIZED tRPC answer', () => {
    expect(isUnauthorizedApproveError(withCode('UNAUTHORIZED'))).toBe(true);
  });

  it('does not treat other ticket statuses or tRPC codes as unauthorized', () => {
    expect(isUnauthorizedApproveError(new StreamTicketHttpError(403, 'Forbidden'))).toBe(false);
    expect(isUnauthorizedApproveError(withCode('NOT_FOUND'))).toBe(false);
    expect(isUnauthorizedApproveError(new Error('offline'))).toBe(false);
  });
});

describe('classifyUnauthorized', () => {
  it('keeps the ask retryable so the next tap can answer it', async () => {
    await expect(classifyUnauthorized()).resolves.toEqual({ kind: 'retryable' });
  });
});

describe('classifyApproveFailure', () => {
  it('keeps an SSO-gated 403 retryable rather than treating it as gone', () => {
    expect(classifyApproveFailure(new StreamTicketHttpError(403, 'sso_required'))).toEqual({
      kind: 'retryable',
    });
  });

  it.each([400, 403, 404, 410])(
    'treats stream-ticket status %s as gone: the ask can never be streamed',
    status => {
      expect(
        classifyApproveFailure(
          new StreamTicketHttpError(status, 'Session not found or access denied')
        )
      ).toEqual({ kind: 'gone' });
    }
  );

  it.each(['NOT_FOUND', 'PRECONDITION_FAILED', 'NOT_APPROVABLE'])(
    'treats terminal tRPC code %s as gone',
    code => {
      expect(classifyApproveFailure(withCode(code))).toEqual({ kind: 'gone' });
    }
  );

  it('treats a 401 ticket and UNAUTHORIZED tRPC code as retryable', () => {
    expect(classifyApproveFailure(new StreamTicketHttpError(401, 'Unauthorized'))).toEqual({
      kind: 'retryable',
    });
    expect(classifyApproveFailure(withCode('UNAUTHORIZED'))).toEqual({ kind: 'retryable' });
  });

  it.each([
    new Error('network down'),
    new StreamTicketHttpError(500, 'server exploded'),
    withCode('INTERNAL_SERVER_ERROR'),
  ])('treats a transient failure as retryable (%s)', rejection => {
    expect(classifyApproveFailure(rejection)).toEqual({ kind: 'retryable' });
  });
});
