import { describe, expect, it, vi } from 'vitest';

/** Mirrors the real class so this pure suite stays free of native auth imports. */
class StreamTicketHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
  }
}

vi.mock('@/lib/cloud-agent-stream-ticket', () => ({ StreamTicketHttpError }));

const { classifyApproveFailure, isUnauthorizedApproveError } = await import('./approve-failure');

describe('isUnauthorizedApproveError', () => {
  it('detects 401 stream-ticket refusals and UNAUTHORIZED tRPC envelopes', () => {
    expect(isUnauthorizedApproveError(new StreamTicketHttpError(401, 'unauthorized'))).toBe(true);
    expect(isUnauthorizedApproveError({ data: { code: 'UNAUTHORIZED' } })).toBe(true);
    expect(isUnauthorizedApproveError({ shape: { data: { code: 'UNAUTHORIZED' } } })).toBe(true);
  });

  it('does not treat other HTTP statuses, terminal codes, or generic errors as unauthorized', () => {
    expect(isUnauthorizedApproveError(new StreamTicketHttpError(403, 'sso_required'))).toBe(false);
    expect(isUnauthorizedApproveError(new StreamTicketHttpError(404, 'not found'))).toBe(false);
    expect(isUnauthorizedApproveError({ data: { code: 'NOT_FOUND' } })).toBe(false);
    expect(isUnauthorizedApproveError(new Error('offline'))).toBe(false);
  });
});

describe('classifyApproveFailure', () => {
  it('keeps organization SSO 403 refusals retryable instead of marking the ask gone', () => {
    expect(classifyApproveFailure(new StreamTicketHttpError(403, 'sso_required'))).toEqual({
      kind: 'retryable',
    });
  });

  it.each([400, 403, 404, 410])(
    'marks non-SSO %i stream-ticket refusals as terminal gone',
    status => {
      expect(classifyApproveFailure(new StreamTicketHttpError(status, 'refused'))).toEqual({
        kind: 'gone',
      });
    }
  );

  it.each([401, 500, 503])('keeps %i stream-ticket errors retryable', status => {
    expect(classifyApproveFailure(new StreamTicketHttpError(status, 'transient'))).toEqual({
      kind: 'retryable',
    });
  });

  it.each(['NOT_FOUND', 'PRECONDITION_FAILED', 'NOT_APPROVABLE'])(
    'marks %s tRPC errors as terminal gone',
    code => {
      expect(classifyApproveFailure({ data: { code } })).toEqual({ kind: 'gone' });
      expect(classifyApproveFailure({ shape: { data: { code } } })).toEqual({ kind: 'gone' });
    }
  );

  it('keeps transient tRPC and transport failures retryable', () => {
    expect(classifyApproveFailure({ data: { code: 'INTERNAL_SERVER_ERROR' } })).toEqual({
      kind: 'retryable',
    });
    expect(classifyApproveFailure({ data: { code: 'UNAUTHORIZED' } })).toEqual({
      kind: 'retryable',
    });
    expect(classifyApproveFailure(new Error('network timeout'))).toEqual({ kind: 'retryable' });
  });
});
