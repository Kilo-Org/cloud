import { createServiceState } from './service-state';
import type { ServiceState, ServiceStateConfig } from './service-state';
import type { Session, QuestionInfo } from '@kilocode/app-shared/opencode';
import { PREPARATION_OUTPUT_TAIL_MAX_BYTES } from './limits';
import { autocommitCompletedDataSchema, preparingDataSchema, SESSION_MAX_COMMITS } from './schemas';
import type { SessionCommit, SessionGoal } from './types';

function makeConfig(overrides?: Partial<ServiceStateConfig>): ServiceStateConfig {
  return { rootSessionId: 'root-1', ...overrides };
}

function makeSession(id: string, parentID?: string): Session {
  return {
    id,
    slug: id,
    projectID: 'proj-1',
    directory: '/tmp',
    title: 'Test Session',
    version: '1',
    time: { created: Date.now(), updated: Date.now() },
    ...(parentID ? { parentID } : {}),
  } as Session;
}

describe('createServiceState', () => {
  describe('replay batching', () => {
    it('publishes the observed snapshot once when replay is canceled without a following event', () => {
      const state = createServiceState(makeConfig());
      const snapshots: ReturnType<typeof state.snapshot>[] = [];
      state.subscribe(() => snapshots.push(state.snapshot()));
      state.beginReplay();
      state.process({ type: 'connected', cloudStatus: { type: 'ready' } });
      state.process({ type: 'session.created', info: makeSession('root-1') });
      state.process({ type: 'question.asked', requestId: 'pending', questions: [] });
      expect(snapshots).toHaveLength(0);
      state.cancelReplay();
      expect(snapshots).toEqual([state.snapshot()]);
      expect(snapshots[0].question?.requestId).toBe('pending');
      expect(snapshots[0].sessionInfo?.id).toBe('root-1');
      expect(snapshots[0].cloudStatus).toEqual({ type: 'ready' });
      state.cancelReplay();
      expect(snapshots).toHaveLength(1);
    });

    it('retains replayed delivery failures without replaying live failure callbacks', () => {
      const onMessageFailed = jest.fn();
      const state = createServiceState(makeConfig({ onMessageFailed }));
      state.beginReplay();
      state.process({
        type: 'cloud.message.failed',
        messageId: 'historical',
        error: 'Delivery exhausted',
        reason: 'exhausted',
        attempts: 5,
      });
      state.endReplay();
      expect(state.getPendingMessages().get('historical')).toEqual({
        status: 'failed',
        error: 'Delivery exhausted',
        reason: 'exhausted',
        attempts: 5,
      });
      expect(onMessageFailed).not.toHaveBeenCalled();
      state.process({
        type: 'cloud.message.failed',
        messageId: 'live',
        error: 'Live delivery exhausted',
        reason: 'exhausted',
      });
      expect(onMessageFailed).toHaveBeenCalledTimes(1);
      expect(onMessageFailed).toHaveBeenCalledWith('live', state.getPendingMessages().get('live'));
    });

    it('does not raise an unchanged error again on a subsequent restore', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.process({ type: 'session.error', error: 'Current failure' });
      onError.mockClear();
      state.beginReplay();
      state.process({ type: 'connected', cloudStatus: { type: 'ready' } });
      state.endReplay();
      expect(state.getStatus()).toEqual({ type: 'error', message: 'Current failure' });
      expect(onError).not.toHaveBeenCalled();
      state.beginReplay();
      state.process({ type: 'session.error', error: 'New failure' });
      state.endReplay();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('New failure');
    });

    it('preserves observed metadata and interaction resolutions when replay is interrupted', () => {
      const onError = jest.fn();
      const onSessionUpdated = jest.fn();
      const onBranchChanged = jest.fn();
      const onQuestionResolved = jest.fn();
      const onPermissionResolved = jest.fn();
      const state = createServiceState(
        makeConfig({
          onError,
          onSessionUpdated,
          onBranchChanged,
          onQuestionResolved,
          onPermissionResolved,
        })
      );
      state.process({ type: 'session.created', info: makeSession('root-1') });
      state.process({ type: 'question.asked', requestId: 'old-question', questions: [] });
      state.process({
        type: 'permission.asked',
        requestId: 'old-permission',
        permission: 'bash',
        patterns: [],
        metadata: {},
        always: [],
      });
      state.beginReplay();
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', model: { providerID: 'provider', id: 'updated-model' } },
      });
      state.process({ type: 'stopped', reason: 'complete', branch: 'updated-branch' });
      state.process({ type: 'connected' });
      state.process({ type: 'session.error', error: 'Historical error' });
      state.cancelReplay();
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ model: { providerID: 'provider', id: 'updated-model' } })
      );
      expect(onBranchChanged).toHaveBeenCalledWith('updated-branch');
      expect(onQuestionResolved).toHaveBeenCalledWith('old-question');
      expect(onPermissionResolved).toHaveBeenCalledWith('old-permission');
      expect(onError).not.toHaveBeenCalled();
      state.beginReplay();
      state.process({ type: 'connected' });
      state.endReplay();
      expect(onBranchChanged).toHaveBeenCalledTimes(1);
      expect(onQuestionResolved).toHaveBeenCalledTimes(1);
      expect(onPermissionResolved).toHaveBeenCalledTimes(1);
    });

    it('coalesces metadata and branch callbacks, drops transient failures, and resumes live callbacks', () => {
      const onError = jest.fn();
      const onPreparationReady = jest.fn();
      const onPreparationFailed = jest.fn();
      const onBranchChanged = jest.fn();
      const onSessionUpdated = jest.fn();
      const onMessageQueued = jest.fn();
      const state = createServiceState(
        makeConfig({
          onError,
          onPreparationReady,
          onPreparationFailed,
          onBranchChanged,
          onSessionUpdated,
          onMessageQueued,
        })
      );
      state.process({ type: 'session.created', info: makeSession('root-1') });
      const notifications = jest.fn();
      state.subscribe(notifications);
      state.beginReplay();
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', model: { providerID: 'provider', id: 'old-model' } },
      });
      state.process({ type: 'preparing', step: 'failed', message: 'Old setup failure' });
      state.process({ type: 'preparing', step: 'ready', message: 'Ready', branch: 'old-branch' });
      state.process({ type: 'stopped', reason: 'complete', branch: 'final-branch' });
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', model: { providerID: 'provider', id: 'final-model' } },
      });
      state.process({ type: 'connected', cloudStatus: { type: 'ready' } });
      expect(notifications).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onPreparationReady).not.toHaveBeenCalled();
      expect(onPreparationFailed).not.toHaveBeenCalled();
      expect(onBranchChanged).not.toHaveBeenCalled();
      expect(onSessionUpdated).not.toHaveBeenCalled();
      state.endReplay();
      expect(notifications).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onBranchChanged).toHaveBeenCalledTimes(1);
      expect(onBranchChanged).toHaveBeenCalledWith('final-branch');
      expect(onSessionUpdated).toHaveBeenCalledTimes(1);
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ model: { providerID: 'provider', id: 'final-model' } })
      );
      state.process({ type: 'cloud.message.queued', messageId: 'live' });
      expect(onMessageQueued).toHaveBeenCalledWith('live');
      state.process({ type: 'session.error', error: 'Live error' });
      expect(onError).toHaveBeenCalledWith('Live error');
    });

    it('does not resolve and re-ask a pending question midway through reconnect restoration', () => {
      const onQuestionAsked = jest.fn();
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionAsked, onQuestionResolved }));
      state.process({ type: 'question.asked', requestId: 'pending', questions: [] });
      onQuestionAsked.mockClear();
      state.beginReplay();
      state.process({ type: 'connected' });
      state.process({ type: 'question.asked', requestId: 'pending', questions: [] });
      expect(onQuestionAsked).not.toHaveBeenCalled();
      expect(onQuestionResolved).not.toHaveBeenCalled();
      state.endReplay();
      expect(onQuestionResolved).not.toHaveBeenCalled();
      expect(onQuestionAsked).toHaveBeenCalledTimes(1);
      onQuestionAsked.mockClear();
      state.beginReplay();
      state.process({ type: 'connected' });
      state.endReplay();
      expect(onQuestionResolved).toHaveBeenCalledWith('pending');
      expect(onQuestionAsked).not.toHaveBeenCalled();
    });

    it('restores callbacks after canceling an incomplete replay', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.beginReplay();
      state.process({ type: 'session.error', error: 'Historical error' });
      state.cancelReplay();
      state.process({ type: 'session.error', error: 'Current error' });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith('Current error');
    });

    it('supersedes a turn error when that active message completes successfully', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'cloud.message.sent', messageId: 'current' });
      state.process({ type: 'session.error', error: 'Transient error' });
      state.process({ type: 'cloud.message.completed', messageId: 'current' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });
  });

  describe('initial state', () => {
    it('starts with connecting activity, idle status, no question, no permission', () => {
      const state = createServiceState(makeConfig());

      expect(state.getActivity()).toEqual({ type: 'connecting' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(state.getQuestion()).toBeNull();
      expect(state.getPermission()).toBeNull();
      expect(state.getSessionInfo()).toBeNull();
    });

    it('snapshot returns all initial state', () => {
      const state = createServiceState(makeConfig());
      const snap = state.snapshot();

      expect(snap.activity).toEqual({ type: 'connecting' });
      expect(snap.status).toEqual({ type: 'idle' });
      expect(snap.cloudStatus).toBeNull();
      expect(snap.setupLog).toEqual([]);
      expect(snap.sessionInfo).toBeNull();
      expect(snap.question).toBeNull();
      expect(snap.permission).toBeNull();
    });
  });

  describe('session.status', () => {
    it('busy on root session sets activity to busy and resets status to idle', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(state.getActivity()).toEqual({ type: 'busy' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('busy on non-root session does not change activity', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'session.status', sessionId: 'unknown-1', status: { type: 'busy' } });

      expect(state.getActivity()).toEqual({ type: 'connecting' });
    });

    it('busy on child session does not change activity', () => {
      const state = createServiceState(makeConfig());
      state.setActivity({ type: 'busy' });

      state.process({ type: 'session.status', sessionId: 'child-1', status: { type: 'busy' } });

      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('busy on child does not reset status', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({ type: 'error', message: 'previous error' });

      state.process({ type: 'session.status', sessionId: 'child-1', status: { type: 'busy' } });

      expect(state.getStatus()).toEqual({ type: 'error', message: 'previous error' });
    });

    it('retry sets activity to retrying with attempt and message', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'session.status',
        sessionId: 'root-1',
        status: { type: 'retry', attempt: 3, message: 'Rate limited', next: 5000 },
      });

      expect(state.getActivity()).toEqual({
        type: 'retrying',
        attempt: 3,
        message: 'Rate limited',
      });
    });

    it.each(['child-1', 'unknown-1'])(
      'retry on %s preserves root activity and status',
      sessionId => {
        const state = createServiceState(makeConfig());
        state.setActivity({ type: 'busy' });
        state.setStatus({ type: 'error', message: 'root error' });
        state.process({
          type: 'session.status',
          sessionId,
          status: { type: 'retry', attempt: 3, message: 'Overloaded', next: 5000 },
        });
        state.process({ type: 'session.status', sessionId, status: { type: 'idle' } });
        expect(state.getActivity()).toEqual({ type: 'busy' });
        expect(state.getStatus()).toEqual({ type: 'error', message: 'root error' });
      }
    );

    it('idle status on root transitions busy to idle', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'idle' } });

      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it('idle status on child does not change root activity', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      state.process({ type: 'session.status', sessionId: 'child-1', status: { type: 'idle' } });

      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('idle status on root transitions any non-idle activity to idle', () => {
      const state = createServiceState(makeConfig());
      expect(state.getActivity()).toEqual({ type: 'connecting' });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'idle' } });

      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it('busy on root resets status to idle (new turn clears previous error)', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({ type: 'error', message: 'old error' });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('busy on root resets status to idle (clears interrupted)', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({ type: 'interrupted' });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('scheduled on root sets a scheduled status with its wake time and idles the activity', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      state.process({
        type: 'session.status',
        sessionId: 'root-1',
        status: { type: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
      });

      expect(state.getStatus()).toEqual({
        type: 'scheduled',
        scheduledAt: '2026-09-24T09:00:00.000Z',
      });
      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it('scheduled without a wake time yields a scheduled status with no time', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'scheduled' } });

      expect(state.getStatus()).toEqual({ type: 'scheduled' });
      expect(state.getStatus()).not.toHaveProperty('scheduledAt');
    });

    it('scheduled on a child does not repaint the root status', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({ type: 'error', message: 'previous error' });

      state.process({
        type: 'session.status',
        sessionId: 'child-1',
        status: { type: 'scheduled' },
      });

      expect(state.getStatus()).toEqual({ type: 'error', message: 'previous error' });
    });

    it.each(['question', 'permission', 'offline'])(
      'leaves activity and status untouched for a %s status',
      type => {
        const state = createServiceState(makeConfig());
        state.setActivity({ type: 'busy' });
        state.setStatus({ type: 'error', message: 'previous error' });

        state.process({
          type: 'session.status',
          sessionId: 'root-1',
          status: { type },
        });

        expect(state.getActivity()).toEqual({ type: 'busy' });
        expect(state.getStatus()).toEqual({ type: 'error', message: 'previous error' });
      }
    );
  });

  describe('stopped', () => {
    it('complete sets activity to idle and fires onBranchChanged with branch', () => {
      const onBranchChanged = jest.fn();
      const state = createServiceState(makeConfig({ onBranchChanged }));
      state.setActivity({ type: 'busy' });

      state.process({ type: 'stopped', reason: 'complete', branch: 'main' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(onBranchChanged).toHaveBeenCalledWith('main');
    });

    it('complete without branch does not fire onBranchChanged', () => {
      const onBranchChanged = jest.fn();
      const state = createServiceState(makeConfig({ onBranchChanged }));

      state.process({ type: 'stopped', reason: 'complete' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(onBranchChanged).not.toHaveBeenCalled();
    });

    it('complete preserves autocommit completed status', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({
        type: 'autocommit',
        step: 'completed',
        message: 'abc fix',
      });

      state.process({ type: 'stopped', reason: 'complete' });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: 'abc fix',
      });
    });

    it('interrupted sets activity to idle and status to interrupted', () => {
      const state = createServiceState(makeConfig());
      state.setActivity({ type: 'busy' });

      state.process({ type: 'stopped', reason: 'interrupted' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
    });

    it('error sets activity to idle, status to error, and fires onError', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.setActivity({ type: 'busy' });

      state.process({ type: 'stopped', reason: 'error' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'Session terminated',
        code: 'session-terminated',
      });
      expect(onError).toHaveBeenCalledWith('Session terminated');
    });

    it('disconnected sets activity to idle, status to disconnected, and fires onError', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.setActivity({ type: 'busy' });

      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'disconnected' });
      expect(onError).toHaveBeenCalledWith('Connection to agent lost');
    });

    it('ignores wrapper disconnect after a completed idle session', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.setActivity({ type: 'busy' });

      state.process({ type: 'stopped', reason: 'complete' });
      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(onError).not.toHaveBeenCalledWith('Connection to agent lost');
    });

    it('escalates an exhausted transport drop to a terminal loss', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'transport-disconnected' });
      expect(state.getStatus()).toEqual({ type: 'disconnected', reconnecting: true });
      expect(onError).not.toHaveBeenCalled();

      state.process({ type: 'stopped', reason: 'transport-disconnected', exhausted: true });
      expect(state.getStatus()).toEqual({ type: 'disconnected', code: 'connection-lost' });
      expect(onError).toHaveBeenCalledWith('Connection lost. Please retry in a moment.');

      // A live connection proves the loss is over: the status clears and a
      // later session.error reaches the reader again.
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(state.getStatus()).toEqual({ type: 'idle' });

      onError.mockClear();
      state.process({ type: 'session.error', error: 'aftershock' });
      expect(onError).toHaveBeenCalledWith('aftershock');
    });

    it('reports an exhausted transport drop once across repeated reports', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'transport-disconnected', exhausted: true });
      state.process({ type: 'stopped', reason: 'transport-disconnected', exhausted: true });

      expect(state.getStatus()).toEqual({ type: 'disconnected', code: 'connection-lost' });
      expect(onError).toHaveBeenCalledTimes(1);

      // A reconnect clears the latch, so the next spent budget reports again.
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      state.process({ type: 'stopped', reason: 'transport-disconnected', exhausted: true });

      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('stopped resets cloudStatus to null when it was preparing', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', step: 'cloning', message: 'Cloning...' },
      });
      expect(state.getCloudStatus()).not.toBeNull();

      state.process({ type: 'stopped', reason: 'error' });

      expect(state.getCloudStatus()).toBeNull();
    });

    it('stopped resets cloudStatus to null when it was finalizing', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'finalizing', step: 'committing', message: 'Committing...' },
      });
      expect(state.getCloudStatus()).not.toBeNull();

      state.process({ type: 'stopped', reason: 'complete' });

      expect(state.getCloudStatus()).toBeNull();
    });

    it('stopped resets cloudStatus to null on disconnected', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', step: 'cloning', message: 'Cloning...' },
      });
      expect(state.getCloudStatus()).not.toBeNull();

      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getCloudStatus()).toBeNull();
    });
  });

  describe('session.error', () => {
    it('fires onError before stopped', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'session.error', error: 'Something went wrong' });

      expect(onError).toHaveBeenCalledWith('Something went wrong');
      expect(state.getStatus()).toEqual({ type: 'error', message: 'Something went wrong' });
    });

    it('scopes child errors to onChildSessionError without touching root state', () => {
      const onError = jest.fn();
      const onChildSessionError = jest.fn();
      const state = createServiceState(makeConfig({ onError, onChildSessionError }));

      state.process({
        type: 'session.error',
        error: 'Requests ending with a model turn are not supported.',
        sessionId: 'child-1',
      });

      expect(onError).not.toHaveBeenCalled();
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(onChildSessionError).toHaveBeenCalledWith(
        'child-1',
        'Requests ending with a model turn are not supported.'
      );
    });

    it('keeps root session errors on onError and root status', () => {
      const onError = jest.fn();
      const onChildSessionError = jest.fn();
      const state = createServiceState(makeConfig({ onError, onChildSessionError }));

      state.process({
        type: 'session.error',
        error: 'Requests ending with a model turn are not supported.',
        sessionId: 'root-1',
      });

      expect(onError).toHaveBeenCalledWith('Requests ending with a model turn are not supported.');
      expect(onChildSessionError).not.toHaveBeenCalled();
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'Requests ending with a model turn are not supported.',
      });
    });

    it('adopts the server-reported root session ID for errors', () => {
      const onError = jest.fn();
      const onChildSessionError = jest.fn();
      const state = createServiceState(makeConfig({ onError, onChildSessionError }));

      state.process({ type: 'session.created', info: makeSession('server-root') });
      state.process({
        type: 'session.error',
        error: 'Root session failed.',
        sessionId: 'server-root',
      });

      expect(onError).toHaveBeenCalledWith('Root session failed.');
      expect(onChildSessionError).not.toHaveBeenCalled();
      expect(state.getStatus()).toEqual({ type: 'error', message: 'Root session failed.' });
    });

    it('keeps events without a sessionId on the legacy root path', () => {
      const onError = jest.fn();
      const onChildSessionError = jest.fn();
      const state = createServiceState(makeConfig({ onError, onChildSessionError }));

      state.process({ type: 'session.error', error: 'Something went wrong' });

      expect(onError).toHaveBeenCalledWith('Something went wrong');
      expect(onChildSessionError).not.toHaveBeenCalled();
      expect(state.getStatus()).toEqual({ type: 'error', message: 'Something went wrong' });
    });

    it('is suppressed after stopped(error) — aftershock absorption', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'error' });
      onError.mockClear();

      state.process({ type: 'session.error', error: 'Aftershock error' });

      expect(onError).not.toHaveBeenCalled();
    });

    it('is suppressed after stopped(interrupted)', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'interrupted' });
      onError.mockClear();

      state.process({ type: 'session.error', error: 'Aftershock' });

      expect(onError).not.toHaveBeenCalled();
    });

    it('is suppressed after stopped(disconnected)', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'disconnected' });
      onError.mockClear();

      state.process({ type: 'session.error', error: 'Aftershock' });

      expect(onError).not.toHaveBeenCalled();
    });

    it('is allowed again after new busy resets terminated flag', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'error' });
      onError.mockClear();

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      state.process({ type: 'session.error', error: 'New error' });

      expect(onError).toHaveBeenCalledWith('New error');
      expect(state.getStatus()).toEqual({ type: 'error', message: 'New error' });
    });
  });

  describe('session.created', () => {
    it('fires onSessionCreated and stores sessionInfo for root sessions', () => {
      const onSessionCreated = jest.fn();
      const state = createServiceState(makeConfig({ onSessionCreated }));
      const info = makeSession('root-1');

      state.process({ type: 'session.created', info });

      expect(onSessionCreated).toHaveBeenCalledWith(info);
      expect(state.getSessionInfo()).toBe(info);
    });

    it('fires onSessionCreated but does not store sessionInfo for child sessions', () => {
      const onSessionCreated = jest.fn();
      const state = createServiceState(makeConfig({ onSessionCreated }));
      const childInfo = makeSession('child-1', 'root-1');

      state.process({ type: 'session.created', info: childInfo });

      expect(onSessionCreated).toHaveBeenCalledWith(childInfo);
      expect(state.getSessionInfo()).toBeNull();
    });

    it('does not adopt a Flow-run ownership session as the root', () => {
      const onSessionCreated = jest.fn();
      const state = createServiceState(makeConfig({ onSessionCreated }));
      const rootInfo = makeSession('root-1');
      state.process({ type: 'session.created', info: rootInfo });
      const runInfo = {
        id: 'ses_flowrun',
        ownership: { type: 'flow-run' as const, sourceSessionID: 'root-1' },
      };

      state.process({ type: 'session.created', info: runInfo });
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(onSessionCreated).toHaveBeenLastCalledWith(runInfo);
      expect(state.getSessionInfo()).toEqual(rootInfo);
      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('does not adopt a malformed ownership declaration as the root', () => {
      const state = createServiceState(makeConfig());
      const rootInfo = makeSession('root-1');
      state.process({ type: 'session.created', info: rootInfo });

      state.process({ type: 'session.created', info: { id: 'ses_flowrun', ownership: null } });
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(state.getSessionInfo()).toEqual(rootInfo);
      expect(state.getActivity()).toEqual({ type: 'busy' });
    });
  });

  describe('session.updated', () => {
    it('fires onSessionUpdated and updates sessionInfo for root sessions', () => {
      const onSessionUpdated = jest.fn();
      const state = createServiceState(makeConfig({ onSessionUpdated }));
      const info = makeSession('root-1');

      state.process({ type: 'session.updated', info });

      expect(onSessionUpdated).toHaveBeenCalledWith(info);
      expect(state.getSessionInfo()).toBe(info);
    });

    it('fires onSessionUpdated but does not update sessionInfo for child sessions', () => {
      const onSessionUpdated = jest.fn();
      const state = createServiceState(makeConfig({ onSessionUpdated }));

      const rootInfo = makeSession('root-1');
      state.process({ type: 'session.created', info: rootInfo });

      const childInfo = makeSession('child-1', 'root-1');
      state.process({ type: 'session.updated', info: childInfo });

      expect(onSessionUpdated).toHaveBeenCalledWith(childInfo);
      expect(state.getSessionInfo()).toBe(rootInfo);
    });
  });

  describe('goal reason preservation', () => {
    const completeGoal: SessionGoal = {
      text: 'Report the goal finished with a reason',
      status: 'complete',
      reason: 'Reported by the working model, not independently verified.',
    };

    it('keeps a known reason when a later update for the same goal omits it', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.created', info: { id: 'root-1', goal: completeGoal } });
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', goal: { text: completeGoal.text, status: 'complete' } },
      });

      expect(state.getSessionInfo()?.goal).toEqual(completeGoal);
    });

    it('drops the reason when the goal status changes (resume)', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.created', info: { id: 'root-1', goal: completeGoal } });
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', goal: { text: completeGoal.text, status: 'active' } },
      });

      expect(state.getSessionInfo()?.goal).toEqual({ text: completeGoal.text, status: 'active' });
    });

    it('drops the reason when the goal text changes (edit)', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.created', info: { id: 'root-1', goal: completeGoal } });
      state.process({
        type: 'session.updated',
        info: { id: 'root-1', goal: { text: 'New objective', status: 'complete' } },
      });

      expect(state.getSessionInfo()?.goal).toEqual({ text: 'New objective', status: 'complete' });
    });

    it('does not carry a reason across a different session', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.created', info: { id: 'root-1', goal: completeGoal } });
      state.process({ type: 'session.created', info: { id: 'root-2' } });

      expect(state.getSessionInfo()).toEqual({ id: 'root-2' });
    });
  });

  describe('question.asked', () => {
    it('sets question state and fires callback', () => {
      const onQuestionAsked = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionAsked }));
      const questions: QuestionInfo[] = [
        { question: 'Allow?', header: 'Permission', options: [{ label: 'Yes', description: '' }] },
      ];

      state.process({
        type: 'question.asked',
        requestId: 'req-1',
        questions,
      });

      expect(state.getQuestion()).toEqual({
        requestId: 'req-1',
        questions,
      });
      expect(onQuestionAsked).toHaveBeenCalledWith('req-1', questions);
    });

    it('sets question state without questions (standalone question)', () => {
      const onQuestionAsked = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionAsked }));

      state.process({ type: 'question.asked', requestId: 'req-2' });

      expect(state.getQuestion()).toEqual({
        requestId: 'req-2',
        questions: undefined,
      });
      expect(onQuestionAsked).toHaveBeenCalledWith('req-2', undefined);
    });
  });

  describe('question.replied', () => {
    it('clears question and fires onQuestionResolved', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));

      state.process({ type: 'question.asked', requestId: 'req-1' });
      state.process({ type: 'question.replied', requestId: 'req-1' });

      expect(state.getQuestion()).toBeNull();
      expect(onQuestionResolved).toHaveBeenCalledWith('req-1');
    });
  });

  describe('question.rejected', () => {
    it('clears question and fires onQuestionResolved', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));

      state.process({ type: 'question.asked', requestId: 'req-1' });
      state.process({ type: 'question.rejected', requestId: 'req-1' });

      expect(state.getQuestion()).toBeNull();
      expect(onQuestionResolved).toHaveBeenCalledWith('req-1');
    });
  });

  describe('question.unreadable', () => {
    const questions: QuestionInfo[] = [
      { question: 'Allow?', header: 'Permission', options: [{ label: 'Yes', description: '' }] },
    ];

    it('tracks a request whose list could not be read', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'question.unreadable', requestId: 'req-1' });

      expect(state.getUnreadableQuestions()).toEqual([{ requestId: 'req-1' }]);
      expect(state.snapshot().unreadableQuestions).toEqual([{ requestId: 'req-1' }]);
      expect(state.getQuestion()).toBeNull();
    });

    it('keeps one notice per request id', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'question.unreadable', requestId: 'req-2' });

      expect(state.getUnreadableQuestions()).toEqual([
        { requestId: 'req-1' },
        { requestId: 'req-2' },
      ]);
    });

    it('clears the notice on question.replied', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'question.replied', requestId: 'req-1' });

      expect(state.getUnreadableQuestions()).toEqual([]);
      expect(onQuestionResolved).toHaveBeenCalledWith('req-1');
    });

    it('clears the notice on question.rejected', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'question.rejected', requestId: 'req-1' });

      expect(state.getUnreadableQuestions()).toEqual([]);
    });

    it('drops the notice when a readable request for the same id arrives', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'question.asked', requestId: 'req-1', questions });

      expect(state.getUnreadableQuestions()).toEqual([]);
      expect(state.getQuestion()?.requestId).toBe('req-1');
    });

    it('replaces a readable card when the same request arrives unreadable', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));

      state.process({ type: 'question.asked', requestId: 'req-1', questions });
      state.process({ type: 'question.unreadable', requestId: 'req-1' });

      expect(state.getQuestion()).toBeNull();
      expect(state.getUnreadableQuestions()).toEqual([{ requestId: 'req-1' }]);
      expect(onQuestionResolved).toHaveBeenCalledWith('req-1');
    });

    it('clears the notice when the session reconnects', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

      expect(state.getUnreadableQuestions()).toEqual([]);
      expect(onQuestionResolved).toHaveBeenCalledWith('req-1');
    });

    it('clears the notice on reset', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'question.unreadable', requestId: 'req-1' });
      state.reset();

      expect(state.getUnreadableQuestions()).toEqual([]);
    });
  });

  describe('preparing', () => {
    it('normal step sets cloudStatus to preparing', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'preparing', step: 'cloning', message: 'Cloning repository...' });

      expect(state.getCloudStatus()).toEqual({
        type: 'preparing',
        step: 'cloning',
        message: 'Cloning repository...',
      });
    });

    it('step ready fires onPreparationReady and sets cloudStatus to ready', () => {
      const onPreparationReady = jest.fn();
      const state = createServiceState(makeConfig({ onPreparationReady }));

      state.process({ type: 'preparing', step: 'ready', message: 'Ready' });

      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
      expect(onPreparationReady).toHaveBeenCalledTimes(1);
    });

    it('step failed fires onPreparationFailed and onError, sets cloudStatus to error', () => {
      const onPreparationFailed = jest.fn();
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onPreparationFailed, onError }));

      state.process({ type: 'preparing', step: 'failed', message: 'Clone failed' });

      expect(state.getCloudStatus()).toEqual({ type: 'error', message: 'Clone failed' });
      expect(onError).toHaveBeenCalledWith('Clone failed');
      expect(onPreparationFailed).toHaveBeenCalledWith('Clone failed');
    });

    it('accumulates setup_commands messages into setupLog', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'preparing',
        step: 'setup_commands',
        message: 'Running setup command 1 of 2: npm install',
      });
      state.process({ type: 'preparing', step: 'setup_commands', message: 'added 42 packages' });
      state.process({
        type: 'preparing',
        step: 'setup_commands',
        message: 'Running setup command 2 of 2: pip install',
      });

      expect(state.getSetupLog()).toEqual([
        'Running setup command 1 of 2: npm install',
        'added 42 packages',
        'Running setup command 2 of 2: pip install',
      ]);
    });

    it('accumulates session setup and start command messages into setupLog', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'preparing',
        step: 'session_setup_commands',
        message: 'Running session setup command 1 of 1: npm install',
      });
      state.process({
        type: 'preparing',
        step: 'start_commands',
        message: 'Running start command 1 of 1: npm run dev',
      });

      expect(state.getSetupLog()).toEqual([
        'Running session setup command 1 of 1: npm install',
        'Running start command 1 of 1: npm run dev',
      ]);
    });

    it('clears setupLog on ready', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'preparing', step: 'setup_commands', message: 'npm install' });
      state.process({ type: 'preparing', step: 'ready', message: 'Ready' });

      expect(state.getSetupLog()).toEqual([]);
    });

    it('clears setupLog on failed', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'preparing', step: 'setup_commands', message: 'npm install' });
      state.process({ type: 'preparing', step: 'failed', message: 'Setup failed' });

      expect(state.getSetupLog()).toEqual([]);
    });

    it('does not accumulate non-setup_commands steps', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'preparing', step: 'cloning', message: 'Cloning...' });
      state.process({ type: 'preparing', step: 'branch', message: 'Creating branch...' });

      expect(state.getSetupLog()).toEqual([]);
    });

    it('v2 attempt lifecycle drives cloudStatus and stale events cannot regress it', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
      };

      state.process({
        ...base,
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      expect(state.getCloudStatus()?.type).toBe('preparing');

      state.process({
        ...base,
        revision: 5,
        timestamp: 2_000,
        step: 'ready',
        message: 'Preparation complete',
        action: 'attempt_completed',
      });
      expect(state.getCloudStatus()).toEqual({ type: 'ready' });

      // A late-arriving wrapper event with an old revision must not flip the
      // session back to 'preparing' — that would disable the chat input.
      state.process({
        ...base,
        revision: 3,
        timestamp: 1_500,
        step: 'kilo_server',
        message: 'Starting Kilo',
        action: 'step_started',
        stepId: 'phase:kilo_server',
        kind: 'phase',
        label: 'kilo server',
      });
      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it('v2 attempt_failed sets cloudStatus to error with the safe error', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });

      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 2,
        timestamp: 2_000,
        step: 'failed',
        message: 'failed',
        action: 'attempt_failed',
        safeError: 'Clone failed',
      });

      expect(state.getCloudStatus()).toEqual({ type: 'error', message: 'Clone failed' });
      expect(state.getPreparationAttempts()).toEqual([
        expect.objectContaining({
          id: 'attempt-1',
          triggerMessageId: 'message-1',
          status: 'failed',
          safeError: 'Clone failed',
        }),
      ]);

      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-2',
        triggerMessageId: 'message-2',
        revision: 1,
        timestamp: 3_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });

      expect(state.getPreparationAttempts()).toEqual([
        expect.objectContaining({
          id: 'attempt-1',
          triggerMessageId: 'message-1',
          status: 'failed',
          safeError: 'Clone failed',
        }),
        expect.objectContaining({
          id: 'attempt-2',
          triggerMessageId: 'message-2',
          status: 'running',
        }),
      ]);
    });

    it('v2 attempt_failed with the cancellation reason reads as a stop', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });

      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 2,
        timestamp: 2_000,
        step: 'failed',
        message: 'preparation_cancelled',
        action: 'attempt_failed',
        safeError: 'preparation_cancelled',
      });

      expect(state.getCloudStatus()).toBeNull();
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
      expect(state.getPreparationAttempts()).toEqual([
        expect.objectContaining({
          id: 'attempt-1',
          status: 'failed',
          safeError: 'preparation_cancelled',
        }),
      ]);
    });

    it.each(['reload', 'reconnect'] as const)(
      'keeps historical cancellation snapshots from interrupting a healthy session on %s',
      connection => {
        const onError = jest.fn();
        const state = createServiceState(makeConfig({ onError }));
        const cancelled = {
          type: 'preparing' as const,
          version: 2 as const,
          attemptId: 'attempt-1',
          triggerMessageId: 'message-1',
          revision: 2,
          timestamp: 2_000,
          step: 'failed' as const,
          message: 'preparation_cancelled',
          action: 'attempt_snapshot' as const,
          attempt: {
            id: 'attempt-1',
            triggerMessageId: 'message-1',
            status: 'failed' as const,
            startedAt: 1_000,
            completedAt: 2_000,
            safeError: 'preparation_cancelled',
            revision: 2,
          },
        };
        const completed = {
          ...cancelled,
          attemptId: 'attempt-2',
          triggerMessageId: 'message-2',
          timestamp: 4_000,
          step: 'ready' as const,
          message: 'Environment prepared',
          attempt: {
            id: 'attempt-2',
            triggerMessageId: 'message-2',
            status: 'completed' as const,
            startedAt: 3_000,
            completedAt: 4_000,
            revision: 2,
          },
        };
        if (connection === 'reconnect') {
          state.process(completed);
          state.process({ type: 'stopped', reason: 'transport-disconnected' });
        }
        state.process({
          type: 'connected',
          sessionStatus: { type: 'idle' },
          cloudStatus: { type: 'ready' },
        });
        state.process(cancelled);
        state.process(completed);
        state.process({
          ...cancelled,
          action: 'step_snapshot',
          stepId: 'phase:workspace_setup',
          stepSnapshot: {
            id: 'phase:workspace_setup',
            key: 'workspace_setup',
            kind: 'phase',
            label: 'Workspace setup',
            status: 'failed',
            startedAt: 1_000,
            completedAt: 2_000,
            safeError: 'preparation_cancelled',
            revision: 2,
          },
        });

        expect(state.getCloudStatus()).toEqual({ type: 'ready' });
        expect(state.getStatus()).toEqual({ type: 'idle' });
        expect(state.getPreparationAttempts()[0]).toMatchObject({
          status: 'failed',
          safeError: 'preparation_cancelled',
          steps: [expect.objectContaining({ status: 'failed' })],
        });
        onError.mockClear();
        state.process({ type: 'session.error', error: 'Current error' });
        expect(onError).toHaveBeenCalledWith('Current error');
        expect(state.getStatus()).toEqual({ type: 'error', message: 'Current error' });
      }
    );

    it('keeps a workspace stop interrupted after the preparation failure arrives', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'message-1',
        error: 'The message was interrupted',
        reason: 'interrupted',
      });
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 2,
        timestamp: 2_000,
        step: 'failed',
        message: 'preparation_cancelled',
        action: 'attempt_failed',
        safeError: 'preparation_cancelled',
      });

      expect(state.getCloudStatus()).toBeNull();
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
      expect(state.getPreparationAttempts()).toEqual([
        expect.objectContaining({
          id: 'attempt-1',
          status: 'failed',
          safeError: 'preparation_cancelled',
        }),
      ]);
    });

    it('clearPreparationAttempts empties the rows and a new attempt starts fresh', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      expect(state.getPreparationAttempts()).toHaveLength(1);

      state.clearPreparationAttempts();

      expect(state.getPreparationAttempts()).toEqual([]);
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-2',
        triggerMessageId: 'message-2',
        revision: 1,
        timestamp: 2_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      expect(state.getPreparationAttempts()).toEqual([
        expect.objectContaining({ id: 'attempt-2', status: 'running' }),
      ]);
    });

    it.each([
      {
        terminalAction: 'attempt_completed' as const,
        terminalStep: 'ready',
        expectedStatus: 'completed' as const,
        expectedCloudStatus: { type: 'ready' as const },
      },
      {
        terminalAction: 'attempt_failed' as const,
        terminalStep: 'failed',
        expectedStatus: 'failed' as const,
        expectedCloudStatus: { type: 'error' as const, message: 'Clone failed' },
        safeError: 'Clone failed',
      },
    ])('does not restart a $expectedStatus attempt', terminal => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
      };

      state.process({
        ...base,
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      state.process({
        ...base,
        revision: 2,
        timestamp: 2_000,
        step: terminal.terminalStep,
        message: 'Clone failed',
        action: terminal.terminalAction,
        ...(terminal.safeError === undefined ? {} : { safeError: terminal.safeError }),
      });
      state.process({
        ...base,
        revision: 3,
        timestamp: 3_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });

      expect(state.getPreparationAttempts()[0]).toMatchObject({
        status: terminal.expectedStatus,
        revision: 2,
        ...(terminal.safeError === undefined ? {} : { safeError: terminal.safeError }),
      });
      expect(state.getCloudStatus()).toEqual(terminal.expectedCloudStatus);
    });

    it('retains late terminal step snapshots without returning to preparing', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
      };

      state.process({
        ...base,
        revision: 1,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
      state.process({
        ...base,
        revision: 2,
        timestamp: 2_000,
        step: 'ready',
        message: 'Preparation complete',
        action: 'attempt_completed',
      });
      state.process({
        ...base,
        revision: 3,
        timestamp: 3_000,
        step: 'setup_commands',
        message: 'Preparation snapshot',
        action: 'step_snapshot',
        stepId: 'command:install',
        stepSnapshot: {
          id: 'command:install',
          key: 'setup_commands',
          kind: 'setup_command',
          label: 'Install dependencies',
          status: 'completed',
          startedAt: 2_500,
          completedAt: 3_000,
          revision: 3,
          outputTail: 'Installed dependencies',
        },
      });

      expect(state.getPreparationAttempts()[0]).toMatchObject({
        status: 'completed',
        revision: 3,
        steps: [
          expect.objectContaining({ id: 'command:install', outputTail: 'Installed dependencies' }),
        ],
      });
      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it('replayed snapshots of a completed attempt leave cloudStatus ready', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 4,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparation snapshot',
        action: 'attempt_snapshot',
        attempt: {
          id: 'attempt-1',
          triggerMessageId: 'message-1',
          status: 'completed',
          startedAt: 1_000,
          completedAt: 2_000,
          revision: 4,
        },
      });
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 3,
        timestamp: 1_500,
        step: 'kilo_server',
        message: 'Preparation snapshot',
        action: 'step_snapshot',
        stepId: 'phase:kilo_server',
        stepSnapshot: {
          id: 'phase:kilo_server',
          key: 'kilo_server',
          kind: 'phase',
          label: 'kilo server',
          status: 'completed',
          startedAt: 1_100,
          completedAt: 1_500,
          revision: 3,
        },
      });

      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it('wrapper attempt_started keeps the original start of a running attempt', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'workspace_setup',
        message: 'Preparing environment',
      };

      state.process({
        ...base,
        revision: 1,
        timestamp: 1_000,
        action: 'attempt_started',
      });
      state.process({
        ...base,
        revision: 1_750_000_000_000,
        timestamp: 9_000,
        action: 'attempt_started',
      });

      expect(state.getPreparationAttempts()[0]?.startedAt).toBe(1_000);
    });

    it('wrapper attempt_started settles the running steps of the previous emitter', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'sandbox_boot',
        message: 'Starting sandbox agent...',
      };

      state.process({ ...base, revision: 1, timestamp: 1_000, action: 'attempt_started' });
      state.process({
        ...base,
        revision: 2,
        timestamp: 2_000,
        action: 'step_started',
        stepId: 'phase:sandbox_boot',
        kind: 'phase',
        label: 'sandbox boot',
      });
      state.process({ ...base, revision: 3, timestamp: 5_000, action: 'attempt_started' });

      const step = state.getPreparationAttempts()[0]?.steps[0];
      expect(step?.status).toBe('completed');
      expect(step?.completedAt).toBe(5_000);
    });

    it('a terminal attempt settles its dangling running steps', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'kilo_server',
        message: 'Starting Kilo...',
      };

      state.process({ ...base, revision: 1, timestamp: 1_000, action: 'attempt_started' });
      state.process({
        ...base,
        revision: 2,
        timestamp: 2_000,
        action: 'step_started',
        stepId: 'phase:kilo_server',
        kind: 'phase',
        label: 'kilo server',
      });
      state.process({
        ...base,
        revision: 3,
        timestamp: 6_000,
        step: 'failed',
        message: 'Clone failed',
        action: 'attempt_failed',
        safeError: 'Clone failed',
      });

      const step = state.getPreparationAttempts()[0]?.steps[0];
      expect(step?.status).toBe('failed');
      expect(step?.safeError).toBe('Clone failed');
      expect(step?.completedAt).toBe(6_000);
    });

    it.each([
      { clock: 'tied', firstTimestamp: 2_000, secondTimestamp: 2_000, commandTimestamp: 2_000 },
      { clock: 'skewed', firstTimestamp: 9_000, secondTimestamp: 1_000, commandTimestamp: 500 },
    ])('keeps causal step order with $clock clocks across updates and reconnect', clocks => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'setup_commands',
        message: 'Running setup commands',
      };
      const firstStepId = 'phase:z_setup_commands:1';
      const secondStepId = 'phase:a_setup_commands:2';
      const commandId = 'command:install';
      const stepIds = [firstStepId, secondStepId, commandId];
      state.process({ ...base, action: 'attempt_started', revision: 1, timestamp: 1_000 });
      state.process({
        ...base,
        action: 'step_started',
        stepId: firstStepId,
        kind: 'phase',
        label: 'Setup commands',
        revision: 2,
        timestamp: clocks.firstTimestamp,
      });
      state.process({
        ...base,
        action: 'step_started',
        stepId: secondStepId,
        kind: 'phase',
        label: 'Setup commands',
        revision: 3,
        timestamp: clocks.secondTimestamp,
      });
      state.process({
        ...base,
        action: 'step_started',
        stepId: commandId,
        parentStepId: secondStepId,
        kind: 'setup_command',
        label: 'Install dependencies',
        command: 'pnpm install',
        commandIndex: 0,
        commandCount: 1,
        revision: 4,
        timestamp: clocks.commandTimestamp,
      });
      expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);

      const updates = [
        { action: 'step_progress', stepId: firstStepId, revision: 5, detail: 'Retrying setup' },
        { action: 'step_output', stepId: commandId, revision: 6, output: 'Installed dependencies' },
        { action: 'step_completed', stepId: commandId, revision: 7, exitCode: 0 },
        { action: 'step_completed', stepId: secondStepId, revision: 8 },
        { action: 'step_completed', stepId: firstStepId, revision: 9 },
      ] as const;
      for (const update of updates) {
        state.process({ ...base, timestamp: 10_000, ...update });
        expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);
        expect(state.getPreparationAttempts()[0]?.steps.map(step => step.startedRevision)).toEqual([
          2, 3, 4,
        ]);
      }
      expect(state.getPreparationAttempts()[0]?.steps[2]).toMatchObject({
        parentStepId: secondStepId,
        command: 'pnpm install',
        outputTail: 'Installed dependencies',
        status: 'completed',
      });
      state.process({ ...base, action: 'attempt_completed', revision: 10, timestamp: 11_000 });

      const attempt = state.getPreparationAttempts()[0];
      if (!attempt) throw new Error('Expected preparation attempt');
      const reconnected = createServiceState(makeConfig());
      reconnected.process({
        type: 'preparing',
        ...preparingDataSchema.parse({
          ...base,
          action: 'attempt_snapshot',
          revision: attempt.revision,
          timestamp: 11_000,
          attempt,
        }),
      });
      for (const stepSnapshot of [...attempt.steps].reverse()) {
        reconnected.process({
          type: 'preparing',
          ...preparingDataSchema.parse({
            ...base,
            action: 'step_snapshot',
            revision: stepSnapshot.revision,
            timestamp: 11_000,
            stepId: stepSnapshot.id,
            stepSnapshot,
          }),
        });
      }
      expect(reconnected.getPreparationAttempts()).toEqual(state.getPreparationAttempts());
      expect(reconnected.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it.each([0, 1_790_000_000_000, undefined])(
      'preserves selected snapshot time %j through live updates and normalized replay',
      snapshotCapturedAt => {
        const state = createServiceState(makeConfig());
        const base = {
          type: 'preparing' as const,
          version: 2 as const,
          attemptId: 'attempt-1',
          triggerMessageId: 'message-1',
          step: 'environment_snapshot',
          message: 'Using environment snapshot',
          timestamp: 2_000,
        };
        state.process({ ...base, action: 'attempt_started', revision: 1 });
        state.process({
          ...base,
          action: 'step_started',
          revision: 2,
          stepId: 'snapshot',
          kind: 'phase',
          label: 'environment snapshot',
        });
        state.process({
          ...base,
          action: 'step_progress',
          revision: 3,
          stepId: 'snapshot',
          detail: base.message,
          ...(snapshotCapturedAt === undefined ? {} : { snapshotCapturedAt }),
        });
        state.process({
          ...base,
          action: 'step_progress',
          revision: 4,
          stepId: 'snapshot',
          detail: `${base.message}; a replacement build is running`,
        });
        state.process({ ...base, action: 'attempt_completed', revision: 5 });
        const attempt = state.getPreparationAttempts()[0];
        if (!attempt) throw new Error('Expected preparation attempt');
        if (snapshotCapturedAt === undefined)
          expect(attempt.steps[0]).not.toHaveProperty('snapshotCapturedAt');
        else expect(attempt.steps[0]).toHaveProperty('snapshotCapturedAt', snapshotCapturedAt);
        const reconnected = createServiceState(makeConfig());
        reconnected.process({
          type: 'preparing',
          ...preparingDataSchema.parse({
            ...base,
            action: 'attempt_snapshot',
            revision: 5,
            attempt,
          }),
        });
        for (const stepSnapshot of attempt.steps) {
          reconnected.process({
            type: 'preparing',
            ...preparingDataSchema.parse({
              ...base,
              action: 'step_snapshot',
              revision: stepSnapshot.revision,
              stepId: stepSnapshot.id,
              stepSnapshot,
            }),
          });
        }
        expect(reconnected.getPreparationAttempts()).toEqual(state.getPreparationAttempts());
      }
    );

    it('keeps only the most recent step output and marks the step truncated', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'setup_commands',
        message: 'Running setup commands',
      };
      state.process({ ...base, action: 'attempt_started', revision: 1, timestamp: 1_000 });
      state.process({
        ...base,
        action: 'step_started',
        stepId: 'command:install',
        kind: 'setup_command',
        label: 'Install dependencies',
        revision: 2,
        timestamp: 2_000,
      });
      const chunk = (index: number): string =>
        `${String(index).padStart(4, '0')}${'y'.repeat(2_043)}\n`;
      let revision = 3;
      for (let index = 0; index < 40; index += 1) {
        state.process({
          ...base,
          action: 'step_output',
          stepId: 'command:install',
          revision,
          timestamp: 3_000,
          output: chunk(index),
        });
        revision += 1;
      }

      const truncated = state.getPreparationAttempts()[0]?.steps[0];
      if (!truncated) throw new Error('Expected preparation step');
      expect(truncated.outputTruncated).toBe(true);
      expect(new TextEncoder().encode(truncated.outputTail ?? '').length).toBeLessThanOrEqual(
        PREPARATION_OUTPUT_TAIL_MAX_BYTES
      );
      expect(truncated.outputTail?.endsWith(chunk(39))).toBe(true);
      expect(truncated.outputTail?.startsWith(chunk(0))).toBe(false);

      state.process({
        ...base,
        action: 'step_output',
        stepId: 'command:install',
        revision,
        timestamp: 4_000,
        output: 'done',
      });
      const appended = state.getPreparationAttempts()[0]?.steps[0];
      expect(appended?.outputTruncated).toBe(true);
      expect(appended?.outputTail?.endsWith('done')).toBe(true);
    });

    it('trims multi-byte step output on a code-point boundary', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'setup_commands',
        message: 'Running setup commands',
      };
      state.process({ ...base, action: 'attempt_started', revision: 1, timestamp: 1_000 });
      state.process({
        ...base,
        action: 'step_started',
        stepId: 'command:install',
        kind: 'setup_command',
        label: 'Install dependencies',
        revision: 2,
        timestamp: 2_000,
      });
      state.process({
        ...base,
        action: 'step_output',
        stepId: 'command:install',
        revision: 3,
        timestamp: 3_000,
        output: '€'.repeat(30_000),
      });

      const step = state.getPreparationAttempts()[0]?.steps[0];
      if (!step) throw new Error('Expected preparation step');
      expect(step.outputTruncated).toBe(true);
      expect(new TextEncoder().encode(step.outputTail ?? '').length).toBeLessThanOrEqual(
        PREPARATION_OUTPUT_TAIL_MAX_BYTES
      );
      expect(step.outputTail?.startsWith('€')).toBe(true);
      expect(step.outputTail).not.toContain('\uFFFD');
    });

    it.each([
      { arrival: ['L', 'A', 'C'] },
      { arrival: ['L', 'C', 'A'] },
      { arrival: ['A', 'L', 'C'] },
      { arrival: ['A', 'C', 'L'] },
      { arrival: ['C', 'L', 'A'] },
      { arrival: ['C', 'A', 'L'] },
    ] as const)('keeps mixed-skew steps in total order for $arrival', row => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'workspace_setup',
        message: 'Preparing environment',
      };
      const snapshotBase = {
        key: 'workspace_setup',
        kind: 'phase' as const,
        label: 'Workspace setup',
        status: 'running' as const,
      };
      const snapshots = {
        L: { ...snapshotBase, id: 'phase:L', startedAt: 2_000, revision: 2 },
        A: { ...snapshotBase, id: 'phase:A', startedAt: 3_000, startedRevision: 10, revision: 10 },
        C: { ...snapshotBase, id: 'phase:C', startedAt: 1_000, startedRevision: 11, revision: 11 },
      };
      const stepIds = ['phase:L', 'phase:A', 'phase:C'];
      state.process({ ...base, action: 'attempt_started', revision: 1, timestamp: 500 });
      for (const key of row.arrival) {
        const stepSnapshot = snapshots[key];
        state.process({
          type: 'preparing',
          ...preparingDataSchema.parse({
            ...base,
            action: 'step_snapshot',
            stepId: stepSnapshot.id,
            revision: stepSnapshot.revision,
            timestamp: 4_000,
            stepSnapshot,
          }),
        });
      }
      expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);

      for (const [index, key] of [...row.arrival, ...row.arrival].entries()) {
        state.process({
          ...base,
          action: 'step_progress',
          stepId: snapshots[key].id,
          revision: 12 + index,
          timestamp: 5_000,
          detail: `Updated ${key}`,
        });
        expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);
        expect(state.getPreparationAttempts()[0]?.steps.map(step => step.startedRevision)).toEqual([
          undefined,
          10,
          11,
        ]);
      }

      const attempt = state.getPreparationAttempts()[0];
      if (!attempt) throw new Error('Expected preparation attempt');
      const reconnected = createServiceState(makeConfig());
      reconnected.process({
        type: 'preparing',
        ...preparingDataSchema.parse({
          ...base,
          action: 'attempt_snapshot',
          revision: attempt.revision,
          timestamp: 5_000,
          attempt,
        }),
      });
      for (const stepSnapshot of [...attempt.steps].reverse()) {
        reconnected.process({
          type: 'preparing',
          ...preparingDataSchema.parse({
            ...base,
            action: 'step_snapshot',
            stepId: stepSnapshot.id,
            revision: stepSnapshot.revision,
            timestamp: 5_000,
            stepSnapshot,
          }),
        });
      }
      expect(reconnected.getPreparationAttempts()).toEqual(state.getPreparationAttempts());
      for (const replayState of [state, reconnected]) {
        replayState.process({
          ...base,
          action: 'step_progress',
          stepId: snapshots.L.id,
          revision: 18,
          timestamp: 6_000,
          detail: 'Progress after reconnect',
        });
        expect(replayState.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(
          stepIds
        );
      }
      expect(reconnected.getPreparationAttempts()).toEqual(state.getPreparationAttempts());
    });

    it('orders legacy snapshots first by start time and stable id through repeated updates', () => {
      const state = createServiceState(makeConfig());
      const base = {
        type: 'preparing' as const,
        version: 2 as const,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        step: 'workspace_setup',
        message: 'Preparing environment',
      };
      state.process({ ...base, action: 'attempt_started', revision: 1, timestamp: 1_000 });
      const snapshots = [
        { id: 'phase:later', startedAt: 1_000, startedRevision: 2, revision: 2 },
        { id: 'phase:z_setup', startedAt: 2_000, revision: 3 },
        { id: 'phase:a_setup', startedAt: 2_000, revision: 4 },
      ];
      for (const snapshot of snapshots) {
        state.process({
          type: 'preparing',
          ...preparingDataSchema.parse({
            ...base,
            action: 'step_snapshot',
            stepId: snapshot.id,
            revision: snapshot.revision,
            timestamp: 4_000,
            stepSnapshot: {
              ...snapshot,
              key: 'workspace_setup',
              kind: 'phase',
              label: 'Workspace setup',
              status: 'running',
            },
          }),
        });
      }
      const stepIds = ['phase:a_setup', 'phase:z_setup', 'phase:later'];
      expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);
      expect(state.getPreparationAttempts()[0]?.steps[0]).not.toHaveProperty('startedRevision');
      expect(state.getPreparationAttempts()[0]?.steps[0]).not.toHaveProperty('parentStepId');
      for (const [index, stepId] of stepIds.entries()) {
        for (const [offset, action] of ['step_progress', 'step_completed'].entries()) {
          state.process({
            ...base,
            action,
            stepId,
            detail: 'Updated detail',
            revision: 5 + index * 2 + offset,
            timestamp: 5_000,
          });
          expect(state.getPreparationAttempts()[0]?.steps.map(step => step.id)).toEqual(stepIds);
        }
      }
    });

    it('hydrates an attempt and its steps from reload snapshots', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 4,
        timestamp: 1_000,
        step: 'workspace_setup',
        message: 'Preparation snapshot',
        action: 'attempt_snapshot',
        attempt: {
          id: 'attempt-1',
          triggerMessageId: 'message-1',
          status: 'completed',
          startedAt: 1_000,
          completedAt: 2_000,
          revision: 4,
        },
      });
      state.process({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'message-1',
        revision: 3,
        timestamp: 1_500,
        step: 'setup_commands',
        message: 'Preparation snapshot',
        action: 'step_snapshot',
        stepId: 'step-1',
        stepSnapshot: {
          id: 'step-1',
          key: 'setup_commands',
          kind: 'setup_command',
          label: 'Install dependencies',
          status: 'completed',
          startedAt: 1_100,
          completedAt: 1_500,
          revision: 3,
          outputTail: 'Installed dependencies',
        },
      });

      expect(state.getPreparationAttempts()).toEqual([
        {
          id: 'attempt-1',
          triggerMessageId: 'message-1',
          status: 'completed',
          startedAt: 1_000,
          completedAt: 2_000,
          revision: 4,
          steps: [
            {
              id: 'step-1',
              key: 'setup_commands',
              kind: 'setup_command',
              label: 'Install dependencies',
              status: 'completed',
              startedAt: 1_100,
              completedAt: 1_500,
              revision: 3,
              outputTail: 'Installed dependencies',
            },
          ],
        },
      ]);
    });
  });

  describe('cloud.status', () => {
    it('cloudStatus defaults to null in initial snapshot', () => {
      const state = createServiceState(makeConfig());
      expect(state.getCloudStatus()).toBeNull();
      expect(state.snapshot().cloudStatus).toBeNull();
    });

    it('preparing sets cloudStatus', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', step: 'cloning', message: 'Cloning...' },
      });
      expect(state.getCloudStatus()).toEqual({
        type: 'preparing',
        step: 'cloning',
        message: 'Cloning...',
      });
    });

    it('ready sets cloudStatus', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'cloud.status', cloudStatus: { type: 'ready' } });
      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it('finalizing sets cloudStatus', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'finalizing', step: 'committing', message: 'Committing...' },
      });
      expect(state.getCloudStatus()).toEqual({
        type: 'finalizing',
        step: 'committing',
        message: 'Committing...',
      });
    });

    it('error sets cloudStatus', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'error', message: 'Sandbox failed' },
      });
      expect(state.getCloudStatus()).toEqual({ type: 'error', message: 'Sandbox failed' });
    });

    it.each(['preparation_cancelled', 'Environment preparation was stopped'])(
      'a preparation cancellation status %s reads as a stop, not an error',
      message => {
        const state = createServiceState(makeConfig());
        state.process({
          type: 'cloud.status',
          cloudStatus: { type: 'preparing', step: 'cloning' },
        });
        state.process({
          type: 'cloud.status',
          cloudStatus: { type: 'error', message },
        });
        expect(state.getCloudStatus()).toBeNull();
        expect(state.getStatus()).toEqual({ type: 'interrupted' });
        expect(state.getActivity()).toEqual({ type: 'idle' });
      }
    );

    it('a preparation cancellation replayed by a durable refresh reads as a stop', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'connected',
        sessionStatus: { type: 'idle' },
        cloudStatus: { type: 'error', message: 'preparation_cancelled' },
      });
      expect(state.getCloudStatus()).toBeNull();
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it('reset clears cloudStatus back to null', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'cloud.status', cloudStatus: { type: 'ready' } });
      state.reset();
      expect(state.getCloudStatus()).toBeNull();
    });

    it('subscribers notified on cloudStatus changes', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);
      state.process({ type: 'cloud.status', cloudStatus: { type: 'ready' } });
      expect(cb).toHaveBeenCalledTimes(1);
    });

    it('setCloudStatus directly updates cloudStatus', () => {
      const state = createServiceState(makeConfig());
      state.setCloudStatus({ type: 'preparing', step: 'cloning' });
      expect(state.getCloudStatus()).toEqual({ type: 'preparing', step: 'cloning' });
    });

    it('setCloudStatus to null clears it', () => {
      const state = createServiceState(makeConfig());
      state.setCloudStatus({ type: 'ready' });
      state.setCloudStatus(null);
      expect(state.getCloudStatus()).toBeNull();
    });
  });

  describe('connected', () => {
    it('sets activity from sessionStatus busy', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'connected', sessionStatus: { type: 'busy' } });
      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('sets activity from sessionStatus idle', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it.each([
      { type: 'busy' as const },
      { type: 'idle' as const },
      { type: 'retry' as const, attempt: 2, message: 'Overloaded', next: 5_000 },
      { type: 'scheduled' as const, scheduledAt: '2026-09-24T09:00:00.000Z' },
      { type: 'scheduled' as const },
    ])('reads $type on connect exactly as a live status event does', status => {
      const live = createServiceState(makeConfig());
      const connected = createServiceState(makeConfig());

      live.process({ type: 'session.status', sessionId: 'root-1', status });
      connected.process({ type: 'connected', sessionStatus: status });

      expect(connected.getActivity()).toEqual(live.getActivity());
      expect(connected.getStatus()).toEqual(live.getStatus());
    });

    it('sets idle activity and carries the wake time from a scheduled sessionStatus', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'connected',
        sessionStatus: { type: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
      });

      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({
        type: 'scheduled',
        scheduledAt: '2026-09-24T09:00:00.000Z',
      });
    });

    it('leaves a scheduled status bare when the server reports no wake time', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'connected', sessionStatus: { type: 'scheduled' } });

      expect(state.getStatus()).toEqual({ type: 'scheduled' });
      expect(state.getStatus()).not.toHaveProperty('scheduledAt');
    });

    it('reports the retry attempt and leaves the lifecycle status to the turn', () => {
      const state = createServiceState(makeConfig());
      state.setStatus({ type: 'error', message: 'Assistant request failed' });

      state.process({
        type: 'connected',
        sessionStatus: { type: 'retry', attempt: 2, message: 'Retrying', next: 5_000 },
      });

      expect(state.getActivity()).toEqual({ type: 'retrying', attempt: 2, message: 'Retrying' });
      expect(state.getStatus()).toEqual({ type: 'error', message: 'Assistant request failed' });
    });

    it.each(['live', 'connect'] as const)(
      'a retry from a %s report re-arms the lost-connection status after a completed turn',
      source => {
        const onError = jest.fn();
        const state = createServiceState(makeConfig({ onError }));
        const retry = { type: 'retry' as const, attempt: 2, message: 'Retrying', next: 5_000 };

        state.process({ type: 'stopped', reason: 'complete' });
        onError.mockClear();
        if (source === 'live') {
          state.process({ type: 'session.status', sessionId: 'root-1', status: retry });
        } else {
          state.process({ type: 'connected', sessionStatus: retry });
        }
        state.process({ type: 'stopped', reason: 'disconnected' });

        expect(state.getStatus()).toEqual({ type: 'disconnected' });
        expect(onError).toHaveBeenCalledWith('Connection to agent lost');
      }
    );

    it('leaves activity and status alone for a status this SDK does not know', () => {
      const state = createServiceState(makeConfig());
      state.setActivity({ type: 'busy' });

      state.process({ type: 'connected', sessionStatus: { type: 'offline' } });

      expect(state.getActivity()).toEqual({ type: 'busy' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('defaults activity to idle when sessionStatus is absent', () => {
      const state = createServiceState(makeConfig());
      expect(state.getActivity()).toEqual({ type: 'connecting' });
      // Connected event without sessionStatus (server has no execution-derived state)
      state.process({ type: 'connected' });
      expect(state.getActivity()).toEqual({ type: 'idle' });
    });

    it('sets cloudStatus when provided', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'connected',
        sessionStatus: { type: 'idle' },
        cloudStatus: { type: 'preparing', step: 'cloning' },
      });
      expect(state.getCloudStatus()).toEqual({ type: 'preparing', step: 'cloning' });
    });

    it('stores bare preparing cloudStatus from connected bootstrap state', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'connected', cloudStatus: { type: 'preparing' } });
      expect(state.getCloudStatus()).toEqual({ type: 'preparing' });
    });

    it('leaves cloudStatus as null when not provided', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(state.getCloudStatus()).toBeNull();
    });

    it('clears question when not provided on reconnect', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'question.asked', requestId: 'req-stale' });
      expect(state.getQuestion()).not.toBeNull();
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(state.getQuestion()).toBeNull();
    });

    it('clears permission when not provided on reconnect', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'permission.asked',
        requestId: 'perm-stale',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      expect(state.getPermission()).not.toBeNull();
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(state.getPermission()).toBeNull();
    });

    it('fires onQuestionResolved when clearing stale question on reconnect', () => {
      const onQuestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved }));
      state.process({ type: 'question.asked', requestId: 'req-stale' });
      onQuestionResolved.mockClear();
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(onQuestionResolved).toHaveBeenCalledWith('req-stale');
    });

    it('fires onPermissionResolved when clearing stale permission on reconnect', () => {
      const onPermissionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onPermissionResolved }));
      state.process({
        type: 'permission.asked',
        requestId: 'perm-stale',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      onPermissionResolved.mockClear();
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(onPermissionResolved).toHaveBeenCalledWith('perm-stale');
    });

    it('does not fire resolve callbacks when no question/permission was pending', () => {
      const onQuestionResolved = jest.fn();
      const onPermissionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onQuestionResolved, onPermissionResolved }));
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      expect(onQuestionResolved).not.toHaveBeenCalled();
      expect(onPermissionResolved).not.toHaveBeenCalled();
    });

    it('clears terminated flag', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));
      state.process({ type: 'stopped', reason: 'error' });
      onError.mockClear();
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });
      state.process({ type: 'session.error', error: 'New error' });
      expect(onError).toHaveBeenCalledWith('New error');
    });

    it('clears disconnected status on reconnect', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'stopped', reason: 'disconnected' });
      expect(state.getStatus()).toEqual({ type: 'disconnected' });

      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('preserves disconnected status on synthetic viewer reconnect without sessionStatus', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'stopped', reason: 'disconnected' });
      expect(state.getStatus()).toEqual({ type: 'disconnected' });

      state.process({ type: 'connected' });

      expect(state.getStatus()).toEqual({ type: 'disconnected' });
    });

    it('clears a reconnecting transport drop on synthetic viewer reconnect', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'transport-disconnected' });
      // A drop the transport retries is not a terminal loss: the status says
      // reconnecting and the reader is told nothing.
      expect(state.getStatus()).toEqual({ type: 'disconnected', reconnecting: true });
      expect(onError).not.toHaveBeenCalled();

      state.process({ type: 'connected' });

      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('sets all fields in one shot', () => {
      const state = createServiceState(makeConfig());
      state.process({
        type: 'connected',
        sessionStatus: { type: 'busy' },
        cloudStatus: { type: 'ready' },
      });
      expect(state.getActivity()).toEqual({ type: 'busy' });
      expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    });

    it('notifies subscribers once', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);
      state.process({
        type: 'connected',
        sessionStatus: { type: 'idle' },
        cloudStatus: { type: 'ready' },
      });
      expect(cb).toHaveBeenCalledTimes(1);
    });
  });

  describe('autocommit_started', () => {
    it('sets status to autocommit started', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_started',
        messageId: 'msg-1',
        message: 'Committing changes...',
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'started',
        message: 'Committing changes...',
      });
    });

    it('defaults message to Committing… when omitted', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'autocommit_started', messageId: 'msg-1' });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'started',
        message: 'Committing…',
        code: 'committing',
      });
    });
  });

  describe('autocommit_completed', () => {
    const localCommit = {
      commitHash: 'a'.repeat(40),
      commitMessage: 'Actual commit\n\nPreserve the body.\n',
      messageId: 'assistant-1',
      userMessageId: 'user-1',
      committedAt: '2026-09-01T10:00:00Z',
      pushStatus: 'failed',
    } satisfies SessionCommit;

    it('retains the canonical local commit when the operation reports failure', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'autocommit_completed', success: false, ...localCommit });
      expect(state.getCommits()).toEqual([localCommit]);
      expect(state.getStatus()).toMatchObject({
        type: 'autocommit',
        step: 'completed',
        commitHash: localCommit.commitHash,
      });
    });

    it('retains repository identity and deduplicates within each repository', () => {
      const state = createServiceState(makeConfig());
      for (const repository of ['acme/web', 'acme/api', 'acme/web']) {
        state.process({ type: 'autocommit_completed', success: true, ...localCommit, repository });
      }
      expect(state.getCommits().map(commit => commit.repository)).toEqual(['acme/web', 'acme/api']);
    });

    it('deduplicates immutable facts and keeps multiple commits at one anchor', () => {
      const state = createServiceState(makeConfig());
      const second = {
        ...localCommit,
        commitHash: 'b'.repeat(40),
        committedAt: '2026-09-01T10:00:01Z',
      };
      state.process({ type: 'autocommit_completed', success: true, ...localCommit });
      state.process({ type: 'autocommit_completed', success: true, ...second });
      state.process({
        type: 'autocommit_completed',
        success: false,
        ...localCommit,
        commitMessage: 'Conflicting replay',
      });
      expect(state.getCommits()).toEqual([localCommit, second]);
      state.clearCommits();
      state.process({ type: 'autocommit_completed', success: true, ...localCommit });
      expect(state.getCommits()).toEqual([]);
      state.reset();
      state.process({ type: 'autocommit_completed', success: true, ...localCommit });
      expect(state.getCommits()).toEqual([localCommit]);
    });

    const commitAtIndex = (index: number): SessionCommit => ({
      ...localCommit,
      commitHash: index.toString(16).padStart(40, '0'),
      messageId: `message-${index}`,
      committedAt: new Date(Date.UTC(2026, 8, 1, 10, 0, 0) + index * 1_000).toISOString(),
    });

    const fillCommits = (state: ServiceState, count: number): void => {
      for (let index = 0; index < count; index += 1) {
        state.process({ type: 'autocommit_completed', success: true, ...commitAtIndex(index) });
      }
    };

    it('trims the autocommit list to its newest budget', () => {
      const state = createServiceState(makeConfig());
      fillCommits(state, SESSION_MAX_COMMITS + 20);
      const retained = state.getCommits();
      expect(retained).toHaveLength(SESSION_MAX_COMMITS);
      expect(retained[0]).toEqual(commitAtIndex(20));
      expect(retained.at(-1)).toEqual(commitAtIndex(SESSION_MAX_COMMITS + 19));
    });

    it('does not resurrect a trimmed commit on replay', () => {
      const state = createServiceState(makeConfig());
      fillCommits(state, SESSION_MAX_COMMITS + 20);
      state.process({ type: 'autocommit_completed', success: true, ...commitAtIndex(0) });
      state.process({
        type: 'autocommit_completed',
        success: true,
        ...commitAtIndex(0),
        commitMessage: 'Replayed with a different message',
      });
      const retained = state.getCommits();
      expect(retained).toHaveLength(SESSION_MAX_COMMITS);
      expect(retained[0]).toEqual(commitAtIndex(20));
    });

    it.each([
      { commitHash: 'abc123' },
      { commitMessage: undefined },
      { commitMessage: '漢'.repeat(6_000) },
      { messageId: '' },
      { messageId: 'a'.repeat(257) },
      { userMessageId: undefined },
      { userMessageId: 'u'.repeat(257) },
      { committedAt: undefined },
      { committedAt: 'not-a-date' },
      { pushStatus: undefined },
      { commitMessageTruncated: false },
    ])('does not retain a commit from incomplete or invalid metadata: %j', invalid => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'autocommit_completed', success: true, ...localCommit, ...invalid });
      expect(state.getCommits()).toEqual([]);
    });

    it('preserves offset timestamps and explicit bounded-message truncation through wire parsing', () => {
      const state = createServiceState(makeConfig());
      const data = autocommitCompletedDataSchema.parse({
        ...localCommit,
        success: false,
        committedAt: '2026-09-01T12:00:00+02:00',
        commitMessage: 'x'.repeat(16 * 1024),
        commitMessageTruncated: true,
      });
      state.process({ type: 'autocommit_completed', ...data });
      expect(state.getCommits()).toEqual([
        expect.objectContaining({
          committedAt: '2026-09-01T12:00:00+02:00',
          commitMessage: data.commitMessage,
          commitMessageTruncated: true,
        }),
      ]);
    });

    it('stores the commit when the wire event carries an explicit false truncation flag', () => {
      const state = createServiceState(makeConfig());
      const data = autocommitCompletedDataSchema.parse({
        messageId: 'msg-1',
        success: true,
        commitHash: 'b'.repeat(40),
        commitMessage: 'feat: add feature',
        userMessageId: 'user-msg-1',
        committedAt: '2026-09-01T12:00:00+02:00',
        pushStatus: 'pushed',
        commitMessageTruncated: false,
      });

      state.process({ type: 'autocommit_completed', ...data });

      expect(state.getCommits()).toEqual([
        expect.objectContaining({
          commitHash: 'b'.repeat(40),
          commitMessage: 'feat: add feature',
          commitMessageTruncated: undefined,
          pushStatus: 'pushed',
        }),
      ]);
    });

    it('never treats a skipped completion as a commit even with stale metadata', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'autocommit_started', messageId: localCommit.messageId });
      state.process({ type: 'autocommit_completed', success: true, skipped: true, ...localCommit });
      expect(state.getCommits()).toEqual([]);
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('success sets status to autocommit completed', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'autocommit_started', messageId: 'msg-1', message: 'Committing...' });
      state.process({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: true,
        commitHash: 'abc123',
        commitMessage: 'feat: add feature',
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: 'abc123 · feat: add feature',
      });
    });

    it('keeps only the subject of a message that has a body', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'autocommit_completed', success: true, ...localCommit });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: 'aaaaaaa · Actual commit',
        commitHash: localCommit.commitHash,
      });
    });

    it('bounds a long subject to 72 UTF-16 code units and marks the cut', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitMessage: 'x'.repeat(200),
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `aaaaaaa · ${'x'.repeat(72)}…`,
        commitHash: localCommit.commitHash,
      });
    });

    it('never ends the cut subject inside an emoji family sequence', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitMessage: '👨‍👩‍👧‍👦'.repeat(40),
      });

      const status = state.getStatus();
      // A family sequence is 11 UTF-16 code units, so six whole sequences fit
      // in the 72-unit cap and the seventh starts the dropped text.
      expect(status).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `aaaaaaa · ${'👨‍👩‍👧‍👦'.repeat(6)}…`,
        commitHash: localCommit.commitHash,
      });
      if (status.type !== 'autocommit') throw new Error('Expected autocommit status');
      const message = status.message;
      expect(message.endsWith('…')).toBe(true);
      const codePoints = Array.from(message.slice(0, -1)).map(char => char.codePointAt(0) ?? 0);
      const lastKept = codePoints[codePoints.length - 1] ?? 0;
      expect(lastKept).not.toBe(0x200d);
      expect(lastKept >= 0x1f1e6 && lastKept <= 0x1f1ff).toBe(false);
    });

    it('keeps whole flag pairs when the cut lands inside a regional-indicator run', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitMessage: 'a' + '🇵🇱'.repeat(50),
      });

      const status = state.getStatus();
      // A flag is 4 UTF-16 code units, so `a` plus seventeen whole flags fit
      // in the 72-unit cap.
      expect(status).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `aaaaaaa · a${'🇵🇱'.repeat(17)}…`,
        commitHash: localCommit.commitHash,
      });
      if (status.type !== 'autocommit') throw new Error('Expected autocommit status');
      const message = status.message;
      expect(message.endsWith('…')).toBe(true);
      const kept = Array.from(message.slice(0, -1)).map(char => char.codePointAt(0) ?? 0);
      const lastKept = kept[kept.length - 1] ?? 0;
      let regionalIndicators = 0;
      while (
        regionalIndicators < kept.length &&
        (kept[kept.length - regionalIndicators - 1] ?? 0) >= 0x1f1e6 &&
        (kept[kept.length - regionalIndicators - 1] ?? 0) <= 0x1f1ff
      ) {
        regionalIndicators += 1;
      }
      // The run ends on a whole pair, so no lone regional indicator is kept.
      expect(lastKept >= 0x1f1e6 && lastKept <= 0x1f1ff).toBe(true);
      expect(regionalIndicators % 2).toBe(0);
    });

    it('drops a trailing joiner with the cluster it belongs to', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitMessage: 'x'.repeat(72) + '\u200d' + 'y',
      });

      const status = state.getStatus();
      // The joiner makes the seventy-second `x` one cluster, and that cluster
      // crosses the 72-unit cap, so the cut keeps seventy-one `x` and no
      // trailing joiner reaches the message.
      expect(status).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `aaaaaaa · ${'x'.repeat(71)}…`,
        commitHash: localCommit.commitHash,
      });
      if (status.type !== 'autocommit') throw new Error('Expected autocommit status');
      const kept = Array.from(status.message.slice(0, -1)).map(char => char.codePointAt(0) ?? 0);
      expect(kept[kept.length - 1] ?? 0).not.toBe(0x200d);
    });

    it('keeps a combining mark with its base when the cut falls inside the cluster', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitMessage: 'a' + 'e\u0301'.repeat(80),
      });

      const status = state.getStatus();
      // The leading `a` offsets every cluster by one unit, so the 72-unit cap
      // lands between an `e` and its combining acute. A plain code-unit cut
      // would keep the bare base and drop the mark; the cluster boundary stops
      // one unit earlier, keeping `a` plus 35 whole clusters.
      expect(status).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `aaaaaaa · a${'e\u0301'.repeat(35)}…`,
        commitHash: localCommit.commitHash,
      });
      if (status.type !== 'autocommit') throw new Error('Expected autocommit status');
      const message = status.message;
      expect(message.endsWith('…')).toBe(true);
      const kept = Array.from(message.slice(0, -1)).map(char => char.codePointAt(0) ?? 0);
      const marks = kept.filter(code => code >= 0x0300 && code <= 0x036f).length;
      const bases = kept.filter(code => code === 0x65).length;
      // The last kept code point is the acute of a whole cluster and the one
      // before it is its base, so no mark is stranded by the cut.
      expect([kept[kept.length - 2], kept[kept.length - 1]]).toEqual([0x65, 0x301]);
      expect(bases).toBe(35);
      expect(marks).toBe(bases);
    });

    it('shows the short hash alone when the message is empty', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        success: true,
        ...localCommit,
        commitHash: 'b'.repeat(64),
        commitMessage: '',
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: 'bbbbbbb',
        commitHash: 'b'.repeat(64),
      });
    });

    it('shows the subject alone when the event carries no hash', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: true,
        commitMessage: 'feat: subject only\n\nbody',
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: 'feat: subject only',
      });
    });

    it('failure sets status to autocommit failed', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'autocommit_started', messageId: 'msg-1', message: 'Committing...' });
      state.process({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: false,
        message: 'Git conflict',
      });

      expect(state.getStatus()).toEqual({
        type: 'autocommit',
        step: 'failed',
        message: 'Git conflict',
      });
    });

    it('skipped clears the running commit indicator', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'autocommit_started', messageId: 'msg-1', message: 'Committing...' });

      state.process({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: false,
        skipped: true,
      });

      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(state.getCommits()).toEqual([]);
    });
  });

  describe('no-op events', () => {
    it('session.idle does not change state', () => {
      const state = createServiceState(makeConfig());
      const before = state.snapshot();

      state.process({ type: 'session.idle', sessionId: 'root-1' });

      expect(state.snapshot()).toEqual(before);
    });

    it('session.turn.close does not change state', () => {
      const state = createServiceState(makeConfig());
      const before = state.snapshot();

      state.process({ type: 'session.turn.close', sessionId: 'root-1', reason: 'done' });

      expect(state.snapshot()).toEqual(before);
    });

    it('warning does not change state', () => {
      const state = createServiceState(makeConfig());
      const before = state.snapshot();

      state.process({ type: 'warning' });

      expect(state.snapshot()).toEqual(before);
    });
  });

  describe('subscribe', () => {
    it('fires callback on state changes', () => {
      const state = createServiceState(makeConfig());
      const callback = jest.fn();
      state.subscribe(callback);

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('fires callback on setActivity', () => {
      const state = createServiceState(makeConfig());
      const callback = jest.fn();
      state.subscribe(callback);

      state.setActivity({ type: 'idle' });

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('fires callback on setStatus', () => {
      const state = createServiceState(makeConfig());
      const callback = jest.fn();
      state.subscribe(callback);

      state.setStatus({ type: 'disconnected' });

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('unsubscribe stops callbacks', () => {
      const state = createServiceState(makeConfig());
      const callback = jest.fn();
      const unsubscribe = state.subscribe(callback);

      unsubscribe();
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });

      expect(callback).not.toHaveBeenCalled();
    });

    it('multiple subscribers all fire', () => {
      const state = createServiceState(makeConfig());
      const cb1 = jest.fn();
      const cb2 = jest.fn();
      state.subscribe(cb1);
      state.subscribe(cb2);

      state.process({ type: 'stopped', reason: 'complete' });

      expect(cb1).toHaveBeenCalledTimes(1);
      expect(cb2).toHaveBeenCalledTimes(1);
    });
  });

  describe('reset', () => {
    it('returns to initial state', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      state.process({
        type: 'session.created',
        info: makeSession('root-1'),
      });
      state.process({ type: 'question.asked', requestId: 'req-1' });
      state.process({ type: 'autocommit_started', messageId: 'msg-1', message: 'committing' });
      state.process({ type: 'stopped', reason: 'error' });

      state.reset();

      expect(state.getActivity()).toEqual({ type: 'connecting' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(state.getCloudStatus()).toBeNull();
      expect(state.getQuestion()).toBeNull();
      expect(state.getSessionInfo()).toBeNull();
    });

    it('clears terminated flag so session.error fires again', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'stopped', reason: 'error' });
      onError.mockClear();

      state.reset();

      state.process({ type: 'session.error', error: 'New error after reset' });
      expect(onError).toHaveBeenCalledWith('New error after reset');
    });

    it('fires subscribers', () => {
      const state = createServiceState(makeConfig());
      const callback = jest.fn();
      state.subscribe(callback);

      state.reset();

      expect(callback).toHaveBeenCalledTimes(1);
    });
  });

  describe('setActivity / setStatus', () => {
    it('setActivity directly updates activity', () => {
      const state = createServiceState(makeConfig());

      state.setActivity({ type: 'busy' });

      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('setStatus directly updates status', () => {
      const state = createServiceState(makeConfig());

      state.setStatus({ type: 'disconnected' });

      expect(state.getStatus()).toEqual({ type: 'disconnected' });
    });

    it('setActivity with retrying', () => {
      const state = createServiceState(makeConfig());

      state.setActivity({ type: 'retrying', attempt: 2, message: 'Reconnecting...' });

      expect(state.getActivity()).toEqual({
        type: 'retrying',
        attempt: 2,
        message: 'Reconnecting...',
      });
    });
  });

  describe('multi-turn lifecycle', () => {
    it('busy → complete → busy again resets terminated flag and allows new turn', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      state.process({ type: 'stopped', reason: 'error' });
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'Session terminated',
        code: 'session-terminated',
      });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      expect(state.getActivity()).toEqual({ type: 'busy' });
      expect(state.getStatus()).toEqual({ type: 'idle' });

      onError.mockClear();
      state.process({ type: 'session.error', error: 'Turn 2 error' });
      expect(onError).toHaveBeenCalledWith('Turn 2 error');
    });

    it('busy → interrupted → busy → complete with branch', () => {
      const onBranchChanged = jest.fn();
      const state = createServiceState(makeConfig({ onBranchChanged }));

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      state.process({ type: 'stopped', reason: 'interrupted' });
      expect(state.getStatus()).toEqual({ type: 'interrupted' });

      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      expect(state.getStatus()).toEqual({ type: 'idle' });

      state.process({ type: 'stopped', reason: 'complete', branch: 'feature/new' });
      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(onBranchChanged).toHaveBeenCalledWith('feature/new');
    });
  });

  describe('permission.asked', () => {
    it('tracks permission state on permission.asked', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['src/**/*.ts'],
        metadata: { reason: 'code generation' },
        always: ['read'],
      });

      expect(state.getPermission()).toEqual({
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['src/**/*.ts'],
        metadata: { reason: 'code generation' },
        always: ['read'],
      });
    });

    it('fires onPermissionAsked callback', () => {
      const onPermissionAsked = jest.fn();
      const state = createServiceState(makeConfig({ onPermissionAsked }));

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['src/**/*.ts'],
        metadata: { reason: 'code generation' },
        always: ['read'],
      });

      expect(onPermissionAsked).toHaveBeenCalledWith(
        'perm-1',
        'file-edit',
        ['src/**/*.ts'],
        { reason: 'code generation' },
        ['read']
      );
    });

    it('includes permission in snapshot', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });

      expect(state.snapshot().permission).toEqual({
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
    });
  });

  describe('permission.replied', () => {
    it('clears permission state on permission.replied', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      expect(state.getPermission()).not.toBeNull();

      state.process({ type: 'permission.replied', requestId: 'perm-1' });

      expect(state.getPermission()).toBeNull();
    });

    it('fires onPermissionResolved callback', () => {
      const onPermissionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onPermissionResolved }));

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      state.process({ type: 'permission.replied', requestId: 'perm-1' });

      expect(onPermissionResolved).toHaveBeenCalledWith('perm-1');
    });
  });

  describe('permission.unreadable', () => {
    it('tracks a request whose scope could not be read', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });

      expect(state.getUnreadablePermissions()).toEqual([{ requestId: 'perm-1' }]);
      expect(state.snapshot().unreadablePermissions).toEqual([{ requestId: 'perm-1' }]);
      expect(state.getPermission()).toBeNull();
    });

    it('keeps one notice per request id', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.process({ type: 'permission.unreadable', requestId: 'perm-2' });

      expect(state.getUnreadablePermissions()).toEqual([
        { requestId: 'perm-1' },
        { requestId: 'perm-2' },
      ]);
    });

    it('clears the notice on permission.replied', () => {
      const onPermissionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onPermissionResolved }));

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.process({ type: 'permission.replied', requestId: 'perm-1' });

      expect(state.getUnreadablePermissions()).toEqual([]);
      expect(onPermissionResolved).toHaveBeenCalledWith('perm-1');
    });

    it('drops the notice when a readable request for the same id arrives', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });

      expect(state.getUnreadablePermissions()).toEqual([]);
      expect(state.getPermission()?.requestId).toBe('perm-1');
    });

    it('replaces a readable card when the same request arrives unreadable', () => {
      const onPermissionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onPermissionResolved }));

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });

      expect(state.getPermission()).toBeNull();
      expect(state.getUnreadablePermissions()).toEqual([{ requestId: 'perm-1' }]);
      expect(onPermissionResolved).toHaveBeenCalledWith('perm-1');
    });

    it('clears the notice when the session reconnects', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

      expect(state.getUnreadablePermissions()).toEqual([]);
    });

    it('clears the notice on reset', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'permission.unreadable', requestId: 'perm-1' });
      state.reset();

      expect(state.getUnreadablePermissions()).toEqual([]);
    });
  });

  describe('reset permission', () => {
    it('clears permission on reset', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'file-edit',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      });
      expect(state.getPermission()).not.toBeNull();

      state.reset();

      expect(state.getPermission()).toBeNull();
    });
  });

  describe('suggestion.shown', () => {
    it('sets suggestion state and fires onSuggestionAsked', () => {
      const onSuggestionAsked = jest.fn();
      const state = createServiceState(makeConfig({ onSuggestionAsked }));
      const actions = [
        { label: 'Review', prompt: '/local-review' },
        { label: 'Skip', prompt: 'no thanks' },
      ];

      state.process({
        type: 'suggestion.shown',
        requestId: 'sug-1',
        text: 'Review?',
        actions,
        callId: 'call-1',
      });

      expect(state.getSuggestion()).toEqual({
        requestId: 'sug-1',
        text: 'Review?',
        actions,
        callId: 'call-1',
      });
      expect(onSuggestionAsked).toHaveBeenCalledWith('sug-1', 'Review?', actions, 'call-1');
    });
  });

  describe('suggestion.accepted', () => {
    it('clears suggestion and fires onSuggestionResolved', () => {
      const onSuggestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onSuggestionResolved }));

      state.process({ type: 'suggestion.shown', requestId: 'sug-1', text: 't', actions: [] });
      state.process({ type: 'suggestion.accepted', requestId: 'sug-1', index: 0 });

      expect(state.getSuggestion()).toBeNull();
      expect(onSuggestionResolved).toHaveBeenCalledWith('sug-1');
    });

    it('second matching resolve is fully a no-op (callback fires exactly once)', () => {
      const onSuggestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onSuggestionResolved }));

      state.process({ type: 'suggestion.shown', requestId: 'sug-1', text: 't', actions: [] });
      state.process({ type: 'suggestion.accepted', requestId: 'sug-1', index: 0 });
      state.process({ type: 'suggestion.dismissed', requestId: 'sug-1' });

      expect(state.getSuggestion()).toBeNull();
      expect(onSuggestionResolved).toHaveBeenCalledTimes(1);
      expect(onSuggestionResolved).toHaveBeenCalledWith('sug-1');
    });

    it('resolve with mismatched requestId does not clear state', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'suggestion.shown', requestId: 'sug-1', text: 't', actions: [] });
      state.process({ type: 'suggestion.accepted', requestId: 'other', index: 0 });

      expect(state.getSuggestion()).toEqual({
        requestId: 'sug-1',
        text: 't',
        actions: [],
      });
    });
  });

  describe('suggestion.dismissed', () => {
    it('clears suggestion and fires onSuggestionResolved', () => {
      const onSuggestionResolved = jest.fn();
      const state = createServiceState(makeConfig({ onSuggestionResolved }));

      state.process({ type: 'suggestion.shown', requestId: 'sug-1', text: 't', actions: [] });
      state.process({ type: 'suggestion.dismissed', requestId: 'sug-1' });

      expect(state.getSuggestion()).toBeNull();
      expect(onSuggestionResolved).toHaveBeenCalledWith('sug-1');
    });
  });

  describe('reset suggestion', () => {
    it('clears suggestion on reset', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'suggestion.shown', requestId: 'sug-1', text: 't', actions: [] });
      expect(state.getSuggestion()).not.toBeNull();

      state.reset();

      expect(state.getSuggestion()).toBeNull();
    });
  });

  describe('child session detection', () => {
    it('root session busy changes activity', () => {
      const state = createServiceState(makeConfig());
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      expect(state.getActivity()).toEqual({ type: 'busy' });
    });

    it('non-root session busy does not change activity', () => {
      const state = createServiceState(makeConfig());
      state.setActivity({ type: 'connecting' });
      state.process({ type: 'session.status', sessionId: 'child-1', status: { type: 'busy' } });
      expect(state.getActivity()).toEqual({ type: 'connecting' });
    });
  });

  describe('cloud.message.* per-message delivery state', () => {
    it('cloud.message.queued records the message as queued', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });

      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
    });

    it('cloud.message.sent clears the pending entry', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.sent', messageId: 'm1' });

      expect(state.getPendingMessages().has('m1')).toBe(false);
    });

    it('cloud.message.completed clears the pending entry', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.completed', messageId: 'm1' });

      expect(state.getPendingMessages().has('m1')).toBe(false);
    });

    it('includes pendingMessages in snapshot', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });

      expect(state.snapshot().pendingMessages.get('m1')).toEqual({ status: 'queued' });
    });

    it('notifies subscribers on queued and sent', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.sent', messageId: 'm1' });

      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('notifies subscribers on queued and completed', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.completed', messageId: 'm1' });

      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('cloud.message.failed with reason=exhausted keeps a failed pending entry', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });

      expect(state.getPendingMessages().get('m1')).toEqual({
        status: 'failed',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });
    });

    it('a replayed failure for a retried message does not restore the footer', () => {
      const resolved = new Set(['m1']);
      const state = createServiceState(
        makeConfig({ isDeliveryFailureResolved: id => resolved.has(id) })
      );

      // The retry cleared the original row's footer, and the DO's stored-event
      // replay delivers its failure again on the next open.
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The agent could not run this message.',
        reason: 'execution',
      });

      expect(state.getPendingMessages().has('m1')).toBe(false);
      // A failure the user has not retried still shows its footer.
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm2',
        error: 'The agent could not run this message.',
        reason: 'execution',
      });
      expect(state.getPendingMessages().get('m2')?.status).toBe('failed');
    });

    it('clearing the failure that set the terminal error undoes the status with it', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.sent', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'The message could not be delivered',
      });

      // The durable memory of retried failures can resolve after this replay
      // applied the failure. Removing it must leave what the
      // suppressed-at-replay path leaves: no footer and no terminal error.
      expect(state.clearFailedMessage('m1')).toBe(true);
      expect(state.getPendingMessages().has('m1')).toBe(false);
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('clearing a failure that never set the terminal error leaves the status alone', () => {
      const state = createServiceState(makeConfig());

      // No `cloud.message.sent` for m1, so this failure is not the active
      // turn's and never set a terminal error.
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });

      expect(state.clearFailedMessage('m1')).toBe(false);
      expect(state.getPendingMessages().has('m1')).toBe(false);
      expect(state.getStatus()).toEqual({ type: 'idle' });
    });

    it('a later sent turn takes the terminal error over', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.sent', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });
      state.process({ type: 'cloud.message.sent', messageId: 'm2' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm2',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });

      // m2 owns the terminal error now; clearing the older failure must not
      // reset the newer turn's state.
      expect(state.clearFailedMessage('m1')).toBe(false);
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'The message could not be delivered',
      });
    });

    it('a later stopped event takes the terminal failure over', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.sent', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });

      // The session then terminates with its own error. That is the terminal
      // state now, so a late prune of the old delivery failure — the durable
      // memory of retried failures can resolve after the replay applied it —
      // must not discard the newer state.
      state.process({ type: 'stopped', reason: 'error' });

      expect(state.clearFailedMessage('m1')).toBe(false);
      expect(state.getStatus()).toEqual({
        type: 'error',
        message: 'Session terminated',
        code: 'session-terminated',
      });
    });

    it('terminal delivery failure resolves a stale preparing status', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', message: 'Setting up environment...' },
      });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'Environment preparation failed',
        reason: 'exhausted',
      });

      // The status carries `event.error`, the Durable Object's safe projection
      // of the failure, so the specific reason survives to the clients that
      // render it; the failed row's typed footer and its Copy action keep the
      // reader's copy.
      expect(state.getCloudStatus()).toEqual({
        type: 'error',
        message: 'Environment preparation failed',
      });
      expect(state.getPendingMessages().get('m1')).toEqual({
        status: 'failed',
        error: 'Environment preparation failed',
        reason: 'exhausted',
      });
    });

    it('an interrupt during preparation clears the preparing status', () => {
      const state = createServiceState(makeConfig());

      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', message: 'Setting up environment...' },
      });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'The message was interrupted',
        reason: 'interrupted',
      });

      expect(state.getCloudStatus()).toBeNull();
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
    });

    it('a terminal preparation cancellation reads as an interrupt', () => {
      const onError = jest.fn();
      const state = createServiceState(makeConfig({ onError }));

      state.process({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing', message: 'Setting up environment...' },
      });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'Environment preparation was stopped',
        reason: 'execution',
      });

      expect(state.getCloudStatus()).toBeNull();
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
      expect(state.getPendingMessages().get('m1')).toEqual({
        status: 'failed',
        error: 'Environment preparation was stopped',
        reason: 'interrupted',
      });
      expect(onError).not.toHaveBeenCalled();
    });

    it('cloud.message.failed with reason=interrupted settles the accepted turn', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.sent', messageId: 'm1' });
      state.process({ type: 'session.status', sessionId: 'root-1', status: { type: 'busy' } });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'Execution was interrupted',
        reason: 'interrupted',
      });

      expect(state.getPendingMessages().get('m1')).toEqual({
        status: 'failed',
        error: 'Execution was interrupted',
        reason: 'interrupted',
      });
      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'interrupted' });
    });

    it('cloud.message.failed with reason=execution keeps a failed pending entry', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'boom',
        reason: 'execution',
      });

      expect(state.getPendingMessages().get('m1')).toEqual({
        status: 'failed',
        error: 'boom',
        reason: 'execution',
      });
    });

    it('cloud.message.queued can repopulate an entry after a failed event', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });
      state.process({ type: 'cloud.message.queued', messageId: 'm1' });

      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
    });

    it('notifies subscribers on failed', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);

      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'x',
        reason: 'execution',
      });

      expect(cb).toHaveBeenCalledTimes(1);
    });

    it('reset clears pendingMessages', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.reset();

      expect(state.getPendingMessages().size).toBe(0);
    });

    it('connected clears pendingMessages (stream replay will repopulate)', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

      expect(state.getPendingMessages().size).toBe(0);
    });

    describe('failed-entry survival', () => {
      const failed = (state: ReturnType<typeof createServiceState>, id: string) =>
        state.getPendingMessages().get(id);

      it('a later queue.changed snapshot for the same id wins over a stale failed entry', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1'] });

        expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      });

      it('a failed entry survives a non-empty queue.changed snapshot', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m2'] });

        expect(failed(state, 'm1')).toEqual({
          status: 'failed',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
      });

      it('a failed entry survives an empty queue.changed snapshot', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'queue.changed', sessionId: 'root-1', queued: [] });

        expect(failed(state, 'm1')).toEqual({
          status: 'failed',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
      });

      it('a failed entry survives connected', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

        expect(failed(state, 'm1')).toEqual({
          status: 'failed',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
      });

      it('connected keeps the failed entry and drops the queued one', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'queued-1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'failed-1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

        expect(state.getPendingMessages().has('queued-1')).toBe(false);
        expect(failed(state, 'failed-1')).toEqual({
          status: 'failed',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
      });

      it('reset clears a failed entry', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.reset();

        expect(state.getPendingMessages().size).toBe(0);
      });

      it('a later queued for the same id replaces the failed entry', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'cloud.message.queued', messageId: 'm1' });

        expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      });

      it('clearFailedMessage removes exactly one failed entry', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm1',
          error: 'flush failed',
          reason: 'exhausted',
          attempts: 5,
        });
        state.process({ type: 'cloud.message.queued', messageId: 'm2' });
        state.process({
          type: 'cloud.message.failed',
          messageId: 'm2',
          error: 'boom',
          reason: 'execution',
        });

        state.clearFailedMessage('m1');

        expect(state.getPendingMessages().has('m1')).toBe(false);
        expect(state.getPendingMessages().get('m2')).toEqual({
          status: 'failed',
          error: 'boom',
          reason: 'execution',
        });
      });
    });

    it('fires onMessageQueued callback with messageId', () => {
      const onMessageQueued = jest.fn();
      const state = createServiceState(makeConfig({ onMessageQueued }));

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });

      expect(onMessageQueued).toHaveBeenCalledWith('m1');
    });

    it('fires onMessageCompleted callback with messageId', () => {
      const onMessageCompleted = jest.fn();
      const state = createServiceState(makeConfig({ onMessageCompleted }));

      state.process({ type: 'cloud.message.completed', messageId: 'm1' });

      expect(onMessageCompleted).toHaveBeenCalledWith('m1');
    });

    it('fires onMessageFailed callback with messageId and state', () => {
      const onMessageFailed = jest.fn();
      const state = createServiceState(makeConfig({ onMessageFailed }));

      state.process({
        type: 'cloud.message.failed',
        messageId: 'm1',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });

      expect(onMessageFailed).toHaveBeenCalledWith('m1', {
        status: 'failed',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });
    });
  });

  describe('queue.changed (CLI reconciliation)', () => {
    it('adds entries on first snapshot (empty → non-empty)', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });

      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
    });

    it('shrinks the snapshot by removing entries not in the new list', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2', 'm3'] });
      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m2', 'm3'] });

      const pending = state.getPendingMessages();
      expect(pending.size).toBe(2);
      expect(pending.has('m1')).toBe(false);
      expect(pending.get('m2')).toEqual({ status: 'queued' });
      expect(pending.get('m3')).toEqual({ status: 'queued' });
    });

    it('clears all entries when the snapshot is empty', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: [] });

      expect(state.getPendingMessages().size).toBe(0);
    });

    it('treats every event as a full snapshot, never a delta', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      // m3 was not in the prior snapshot and is not in this one either —
      // it must NOT survive because the new event is authoritative.
      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });

      const pending = state.getPendingMessages();
      expect(pending.size).toBe(2);
      expect(pending.has('m1')).toBe(true);
      expect(pending.has('m2')).toBe(true);
    });

    it('notifies subscribers on every change', () => {
      const state = createServiceState(makeConfig());
      const cb = jest.fn();
      state.subscribe(cb);

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1'] });
      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: [] });
      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m2', 'm3'] });

      expect(cb).toHaveBeenCalledTimes(3);
    });
  });

  describe('stopped × pendingMessages interaction', () => {
    it('stopped(complete) does NOT clear pendingMessages', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'stopped', reason: 'complete' });

      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
    });

    it('stopped(disconnected) after stopped(complete) still clears pendingMessages', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1'] });
      state.process({ type: 'stopped', reason: 'complete' });
      // The disconnected branch is reached even when completed === true;
      // the clear runs before the `if (completed) break` short-circuit.
      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getPendingMessages().size).toBe(0);
    });

    it('stopped(disconnected) clears pendingMessages', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getPendingMessages().size).toBe(0);
    });

    it('stopped(disconnected) clears pendingMessages even when completed === true', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'stopped', reason: 'complete' });
      // completed is now true — a subsequent disconnect must still clear the
      // CLI pending queue because the session can no longer dequeue from it.
      state.process({ type: 'stopped', reason: 'disconnected' });

      expect(state.getPendingMessages().size).toBe(0);
    });

    it('stopped(transport-disconnected) does NOT clear pendingMessages (CLI queue.changed)', () => {
      // transport-disconnected is never emitted by the CLI transport (only
      // cli-live-transport's `disconnected`), so this case existing for a
      // CLI-populated queue is a defensive/no-op check.
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'stopped', reason: 'transport-disconnected' });

      expect(state.getPendingMessages().size).toBe(2);
    });

    it('stopped(transport-disconnected) does NOT clear pendingMessages (cloud-agent cloud.message.queued)', () => {
      // Only cloud-agent-transport.ts emits transport-disconnected, and only
      // on a purely client-side WebSocket blip with no backend-durable event
      // and no snapshot-replay path that would repopulate pendingMessages
      // afterward. Clearing here would permanently drop a "Queued" badge for
      // a message that is still genuinely queued server-side.
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.queued', messageId: 'm2' });
      state.process({ type: 'stopped', reason: 'transport-disconnected' });

      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
    });

    it('stopped(interrupted) does NOT clear pendingMessages — cloud.message.failed handles that', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      state.process({ type: 'stopped', reason: 'interrupted' });

      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
    });

    it('no cross-talk: a session that only receives cloud.message.* events is unaffected by queue.changed handling', () => {
      const state = createServiceState(makeConfig());

      state.process({ type: 'cloud.message.queued', messageId: 'm1' });
      state.process({ type: 'cloud.message.queued', messageId: 'm2' });
      // The cloud-agent session's pending set uses the same map shape, so an
      // empty queue.changed snapshot (which a CLI session might receive during
      // subscribe) would wipe it. Verify that a real cloud-agent session that
      // never receives queue.changed keeps its own entries intact.
      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });
    });

    it('ignores a queue.changed snapshot from a non-root (child/subagent) session', () => {
      // Child/subagent sessions forward their own session.queue.changed
      // events through the same shared pendingMessages map (cli-live-transport
      // forwards events whose parentSessionId matches the root, and
      // remote-sender always replays an empty snapshot for children on
      // subscribe). A root session's real queued messages must survive an
      // empty (or non-empty) snapshot that names a different sessionId.
      const state = createServiceState(makeConfig());

      state.process({ type: 'queue.changed', sessionId: 'root-1', queued: ['m1', 'm2'] });
      expect(state.getPendingMessages().size).toBe(2);

      // A child session's empty snapshot must not wipe the root's entries.
      state.process({ type: 'queue.changed', sessionId: 'child-1', queued: [] });
      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().get('m1')).toEqual({ status: 'queued' });
      expect(state.getPendingMessages().get('m2')).toEqual({ status: 'queued' });

      // A child session's non-empty snapshot must not overwrite the root's
      // entries with unrelated child message IDs.
      state.process({ type: 'queue.changed', sessionId: 'child-1', queued: ['child-m1'] });
      expect(state.getPendingMessages().size).toBe(2);
      expect(state.getPendingMessages().has('child-m1')).toBe(false);
    });
  });

  describe('blocking-request queue', () => {
    describe('permission queue', () => {
      it('two asks preserve the oldest as head', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({
          type: 'permission.asked',
          requestId: 'perm-2',
          permission: 'bash',
          patterns: ['**'],
          metadata: { command: 'rm' },
          always: [],
        });

        expect(state.getPermission()).toEqual({
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
      });

      it('resolving the head reveals the next entry', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({
          type: 'permission.asked',
          requestId: 'perm-2',
          permission: 'bash',
          patterns: ['**'],
          metadata: { command: 'rm' },
          always: [],
        });
        state.process({ type: 'permission.replied', requestId: 'perm-1' });

        expect(state.getPermission()).toEqual({
          requestId: 'perm-2',
          permission: 'bash',
          patterns: ['**'],
          metadata: { command: 'rm' },
          always: [],
        });
      });

      it('resolving the last entry leaves the queue empty', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({ type: 'permission.replied', requestId: 'perm-1' });

        expect(state.getPermission()).toBeNull();
      });

      it('an unknown resolve preserves the queue', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({ type: 'permission.replied', requestId: 'perm-unknown' });

        expect(state.getPermission()).toEqual({
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
      });

      it('a repeat ask with the same requestId replaces the payload', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'edit',
          patterns: ['**/*.js'],
          metadata: { reason: 'changed' },
          always: ['read'],
        });

        expect(state.getPermission()).toEqual({
          requestId: 'perm-1',
          permission: 'edit',
          patterns: ['**/*.js'],
          metadata: { reason: 'changed' },
          always: ['read'],
        });

        // Resolving once leaves the queue empty — no duplicate was queued.
        state.process({ type: 'permission.replied', requestId: 'perm-1' });
        expect(state.getPermission()).toBeNull();
      });
    });

    describe('question queue', () => {
      const q1: QuestionInfo[] = [
        { question: 'Pick a color', header: 'Color', options: [{ label: 'Red', description: '' }] },
      ];
      const q2: QuestionInfo[] = [
        {
          question: 'Pick a shape',
          header: 'Shape',
          options: [{ label: 'Circle', description: '' }],
        },
      ];

      it('two asks preserve the oldest as head', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'question.asked', requestId: 'q-1', questions: q1 });
        state.process({ type: 'question.asked', requestId: 'q-2', questions: q2 });

        expect(state.getQuestion()).toEqual({ requestId: 'q-1', questions: q1 });
      });

      it('resolving the head reveals the next entry', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'question.asked', requestId: 'q-1', questions: q1 });
        state.process({ type: 'question.asked', requestId: 'q-2', questions: q2 });
        state.process({ type: 'question.replied', requestId: 'q-1' });

        expect(state.getQuestion()).toEqual({ requestId: 'q-2', questions: q2 });
      });

      it('resolving the last entry leaves the queue empty', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'question.asked', requestId: 'q-1', questions: q1 });
        state.process({ type: 'question.replied', requestId: 'q-1' });

        expect(state.getQuestion()).toBeNull();
      });

      it('an unknown resolve preserves the queue', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'question.asked', requestId: 'q-1', questions: q1 });
        state.process({ type: 'question.replied', requestId: 'q-unknown' });

        expect(state.getQuestion()).toEqual({ requestId: 'q-1', questions: q1 });
      });

      it('a repeat ask with the same requestId replaces the payload', () => {
        const state = createServiceState(makeConfig());

        state.process({ type: 'question.asked', requestId: 'q-1', questions: q1 });
        state.process({ type: 'question.asked', requestId: 'q-1', questions: q2 });

        expect(state.getQuestion()).toEqual({ requestId: 'q-1', questions: q2 });

        state.process({ type: 'question.replied', requestId: 'q-1' });
        expect(state.getQuestion()).toBeNull();
      });
    });

    describe('connected bulk-clear', () => {
      it('clears all pending permissions and fires one resolve per held id', () => {
        const onPermissionResolved = jest.fn();
        const state = createServiceState(makeConfig({ onPermissionResolved }));

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({
          type: 'permission.asked',
          requestId: 'perm-2',
          permission: 'bash',
          patterns: ['**'],
          metadata: {},
          always: [],
        });

        state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

        expect(state.getPermission()).toBeNull();
        expect(onPermissionResolved).toHaveBeenCalledTimes(2);
        expect(onPermissionResolved).toHaveBeenCalledWith('perm-1');
        expect(onPermissionResolved).toHaveBeenCalledWith('perm-2');
      });

      it('clears all pending questions and fires one resolve per held id', () => {
        const onQuestionResolved = jest.fn();
        const state = createServiceState(makeConfig({ onQuestionResolved }));
        const qs: QuestionInfo[] = [{ question: 'Q?', header: 'Q', options: [] }];

        state.process({ type: 'question.asked', requestId: 'q-1', questions: qs });
        state.process({ type: 'question.asked', requestId: 'q-2', questions: qs });

        state.process({ type: 'connected', sessionStatus: { type: 'idle' } });

        expect(state.getQuestion()).toBeNull();
        expect(onQuestionResolved).toHaveBeenCalledTimes(2);
        expect(onQuestionResolved).toHaveBeenCalledWith('q-1');
        expect(onQuestionResolved).toHaveBeenCalledWith('q-2');
      });
    });

    describe('snapshot head-only', () => {
      it('snapshot.question returns the head when two entries are pending', () => {
        const state = createServiceState(makeConfig());
        const qs: QuestionInfo[] = [{ question: 'First?', header: 'Q', options: [] }];
        const qs2: QuestionInfo[] = [{ question: 'Second?', header: 'Q', options: [] }];

        state.process({ type: 'question.asked', requestId: 'q-1', questions: qs });
        state.process({ type: 'question.asked', requestId: 'q-2', questions: qs2 });

        expect(state.snapshot().question).toEqual({ requestId: 'q-1', questions: qs });
      });

      it('snapshot.permission returns the head when two entries are pending', () => {
        const state = createServiceState(makeConfig());

        state.process({
          type: 'permission.asked',
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
        state.process({
          type: 'permission.asked',
          requestId: 'perm-2',
          permission: 'bash',
          patterns: ['**'],
          metadata: {},
          always: [],
        });

        expect(state.snapshot().permission).toEqual({
          requestId: 'perm-1',
          permission: 'write',
          patterns: ['*.ts'],
          metadata: {},
          always: [],
        });
      });
    });
  });
});
