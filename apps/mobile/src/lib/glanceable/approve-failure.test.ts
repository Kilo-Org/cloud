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

const { classifyApproveError } = await import('./approve-failure');

function withCode(code: string): Error {
  return Object.assign(new Error(code), { data: { code } });
}

describe('classifyApproveError', () => {
  it.each([400, 403, 404, 410])('treats a stream-ticket refusal with %s as gone', status => {
    expect(
      classifyApproveError(new StreamTicketHttpError(status, 'Session not found or access denied'))
    ).toEqual({ kind: 'gone' });
  });

  it('keeps an SSO-required stream-ticket 403 retryable', () => {
    expect(classifyApproveError(new StreamTicketHttpError(403, 'sso_required'))).toEqual({
      kind: 'retryable',
    });
  });

  it('keeps a 401 stream-ticket refusal retryable', () => {
    expect(classifyApproveError(new StreamTicketHttpError(401, 'Unauthorized'))).toEqual({
      kind: 'retryable',
    });
  });

  it.each(['NOT_FOUND', 'PRECONDITION_FAILED', 'NOT_APPROVABLE'])(
    'treats the terminal tRPC code %s as gone',
    code => {
      expect(classifyApproveError(withCode(code))).toEqual({ kind: 'gone' });
    }
  );

  it('keeps an UNAUTHORIZED tRPC error retryable', () => {
    expect(classifyApproveError(withCode('UNAUTHORIZED'))).toEqual({ kind: 'retryable' });
  });

  it.each([new Error('network down'), withCode('INTERNAL_SERVER_ERROR'), null])(
    'keeps a transient failure (%s) retryable',
    value => {
      expect(classifyApproveError(value)).toEqual({ kind: 'retryable' });
    }
  );
});
