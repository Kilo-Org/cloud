import { describe, expect, it } from '@jest/globals';
import {
  isSessionFailureHistoryEnabled,
  isTerminalAccessError,
  shouldRetryFailureQuery,
} from './SessionFailureHistory';

function trpcLikeError(data: Record<string, unknown>): Error {
  return Object.assign(new Error('failed'), { data });
}

describe('isTerminalAccessError', () => {
  it.each([
    [{ code: 'FORBIDDEN' }],
    [{ code: 'UNAUTHORIZED' }],
    [{ code: 'NOT_FOUND' }],
    [{ httpStatus: 403 }],
    [{ httpStatus: 404 }],
  ])('treats %j as a permanent denial', data => {
    expect(isTerminalAccessError(trpcLikeError(data))).toBe(true);
  });

  it.each([
    { data: {}, shape: { code: 'FORBIDDEN' } },
    { data: {}, shape: { data: { code: 'NOT_FOUND' } } },
    { shape: { data: { httpStatus: 404 } } },
  ])('treats shape-envelope %j as a permanent denial', error => {
    expect(isTerminalAccessError(error)).toBe(true);
  });

  it.each([null, undefined, 'boom', new Error('network'), { data: { httpStatus: 500 } }])(
    'does not treat %j as a permanent denial',
    error => {
      expect(isTerminalAccessError(error)).toBe(false);
    }
  );
});

describe('shouldRetryFailureQuery', () => {
  it('does not retry a permanent denial', () => {
    expect(shouldRetryFailureQuery(0, trpcLikeError({ code: 'FORBIDDEN' }))).toBe(false);
    expect(shouldRetryFailureQuery(0, trpcLikeError({ httpStatus: 403 }))).toBe(false);
  });

  it('does not retry other 4xx answers', () => {
    expect(
      shouldRetryFailureQuery(0, trpcLikeError({ code: 'BAD_REQUEST', httpStatus: 400 }))
    ).toBe(false);
    expect(shouldRetryFailureQuery(0, { data: {}, shape: { data: { httpStatus: 400 } } })).toBe(
      false
    );
  });

  it('retries transport failures and 5xx answers within the bound', () => {
    expect(shouldRetryFailureQuery(0, new Error('network'))).toBe(true);
    expect(shouldRetryFailureQuery(1, trpcLikeError({ httpStatus: 503 }))).toBe(true);
    expect(shouldRetryFailureQuery(2, trpcLikeError({ httpStatus: 503 }))).toBe(false);
    expect(shouldRetryFailureQuery(2, new Error('network'))).toBe(false);
  });
});

describe('isSessionFailureHistoryEnabled', () => {
  it.each([
    'workspace_00000000-0000-4000-8000-000000000001',
    'agent_00000000-0000-4000-8000-000000000002',
    'sess_00000000-0000-4000-8000-000000000003',
  ])('enables failure history for cloud-agent session %s', sessionId => {
    expect(isSessionFailureHistoryEnabled(sessionId)).toBe(true);
  });

  it.each([
    'ses_00000000-0000-4000-8000-000000000004',
    'worktree_00000000-0000-4000-8000-000000000005',
    '00000000-0000-4000-8000-000000000006',
  ])('excludes non-cloud-agent session %s', sessionId => {
    expect(isSessionFailureHistoryEnabled(sessionId)).toBe(false);
  });
});
