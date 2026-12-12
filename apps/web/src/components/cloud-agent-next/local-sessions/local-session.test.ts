import { describe, expect, it } from '@jest/globals';
import { NETWORK_SECRET_STORE_REJECTION_MESSAGES } from '@kilocode/worker-utils/network-secrets';
import { ENVIRONMENT_SNAPSHOT_START_MESSAGES } from '@kilocode/worker-utils/cloud-agent-failure';
import type { StoredSession } from '../types';
import {
  localSessionFailureReason,
  reconcileLocalSessions,
  withLocalSessions,
  type LocalSession,
} from './local-session';

const local: LocalSession = {
  kiloSessionId: 'ses_local',
  operationKey: '00000000-0000-4000-8000-000000000000',
  organizationId: null,
  worktreeId: 'worktree_a',
  request: { kind: 'worktree-chat', sourceKiloSessionId: 'ses_source' },
  repository: 'kilo/repo',
  branch: 'main',
  composer: null,
  firstMessage: null,
  createdAt: '2026-10-16T10:00:00.000Z',
  sync: { state: 'syncing' },
};

function listed(sessionId: string): StoredSession {
  return {
    sessionId,
    repository: 'kilo/repo',
    prompt: 'Server title',
    mode: 'code',
    model: '',
    status: 'active',
    createdAt: '2026-10-16T09:00:00.000Z',
    updatedAt: '2026-10-16T09:00:00.000Z',
    messages: [],
  };
}

describe('withLocalSessions', () => {
  it('keeps a local chat first through a refetch that does not list it yet', () => {
    const merged = withLocalSessions([listed('ses_old')], [local], null);

    expect(merged.map(session => [session.sessionId, session.localSync])).toEqual([
      ['ses_local', 'syncing'],
      ['ses_old', undefined],
    ]);
  });

  it('lets the server row win once it lists the same id', () => {
    const merged = withLocalSessions([listed('ses_local')], [local], null);

    expect(merged).toEqual([listed('ses_local')]);
  });

  it('ignores local chats of another organization', () => {
    expect(withLocalSessions([], [{ ...local, organizationId: 'org' }], null)).toEqual([]);
  });
});

describe('localSessionFailureReason', () => {
  function serverError(message: string, data: Record<string, unknown>): Error {
    return Object.assign(new Error(message), { data });
  }

  it.each(Object.values(NETWORK_SECRET_STORE_REJECTION_MESSAGES))(
    'returns the stored-secret refusal that the server answered with BAD_REQUEST: %s',
    message => {
      expect(localSessionFailureReason(serverError(message, { code: 'BAD_REQUEST' }))).toBe(
        message
      );
    }
  );

  it('returns the refusal when the server answered HTTP 400 without a code', () => {
    const message = NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo;

    expect(localSessionFailureReason(serverError(message, { httpStatus: 400 }))).toBe(message);
  });

  it.each([
    ['building', ENVIRONMENT_SNAPSHOT_START_MESSAGES.building],
    ['backoff', ENVIRONMENT_SNAPSHOT_START_MESSAGES.backoff],
    ['expired', ENVIRONMENT_SNAPSHOT_START_MESSAGES.rebuild],
  ])(
    'returns the environment-snapshot create refusal the server answered with PRECONDITION_FAILED: %s',
    (_label, message) => {
      expect(localSessionFailureReason(serverError(message, { code: 'PRECONDITION_FAILED' }))).toBe(
        message
      );
    }
  );

  it('returns nothing for a PRECONDITION_FAILED that is not an environment-snapshot refusal', () => {
    expect(
      localSessionFailureReason(
        serverError('Something else is wrong', { code: 'PRECONDITION_FAILED' })
      )
    ).toBeUndefined();
  });

  it.each([
    ['an internal refusal', serverError('Session not found', { code: 'BAD_REQUEST' })],
    [
      'a refusal message without the refused status',
      serverError(NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo, {
        code: 'INTERNAL_SERVER_ERROR',
      }),
    ],
    [
      'a refusal message with more text around it',
      serverError(`${NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo} Retry later.`, {
        code: 'BAD_REQUEST',
      }),
    ],
    [
      'a transport failure without a server answer',
      new Error(NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo),
    ],
    [
      'a value that is not an error',
      {
        message: NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo,
        data: { code: 'BAD_REQUEST' },
      },
    ],
  ])('returns nothing for %s', (_label, error) => {
    expect(localSessionFailureReason(error)).toBeUndefined();
  });
});

describe('reconcileLocalSessions', () => {
  const synced: LocalSession = { ...local, sync: { state: 'synced' } };
  const failed: LocalSession = {
    ...local,
    sync: { state: 'failed', message: 'lost', retrySameAttempt: true, billingFailure: null },
  };
  const listed = new Set(['ses_local']);

  it('drops a listed synced session unless it is open', () => {
    expect(reconcileLocalSessions([synced], listed, null)).toEqual([]);
    expect(reconcileLocalSessions([synced], listed, 'ses_local')).toEqual([synced]);
  });

  it('treats a listed failure as synced, and leaves syncing and unlisted sessions', () => {
    expect(reconcileLocalSessions([failed], listed, 'ses_local')).toEqual([synced]);
    const pending = [local, failed];
    expect(reconcileLocalSessions(pending, new Set(), null)).toBe(pending);
    expect(reconcileLocalSessions([local], listed, null)).toEqual([local]);
  });
});
