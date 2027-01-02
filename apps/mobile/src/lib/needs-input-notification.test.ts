/* eslint-disable max-lines -- one suite pins the plan's publish/dismiss decisions */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeCached } from '@/lib/active-sessions-live-sync.test-helpers';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';
import {
  applyNeedsInputNotifications,
  type NeedsInputNotificationRow,
  planNeedsInputNotifications,
  reconcileNotifiedAfterApply,
  shouldPublishForSession,
} from './needs-input-notification';
import {
  clearNeedsInputPresentationState,
  clearPostedNeedsInputNotification,
  commitNeedsInputPlan,
  dropPostedNeedsInputNotification,
  getPostedNeedsInputEntry,
  getPostedNeedsInputRows,
  markNeedsInputReplyResult,
  notificationIdentifierForSession,
  readNeedsInputPresentation,
  reconcileNeedsInputPlan,
} from './needs-input-presentation';

const mocks = vi.hoisted(() => ({
  scheduleNotificationAsync: vi.fn(),
  dismissNotificationAsync: vi.fn(),
  getPresentedNotificationsAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
}));

vi.mock('expo-notifications', () => ({
  PermissionStatus: { GRANTED: 'granted' },
  scheduleNotificationAsync: mocks.scheduleNotificationAsync,
  dismissNotificationAsync: mocks.dismissNotificationAsync,
  getPresentedNotificationsAsync: mocks.getPresentedNotificationsAsync,
  getPermissionsAsync: mocks.getPermissionsAsync,
}));

const ACTIVE = 'active';
const AWAY = '/agent-chat/ses_other';

function notifiedRow(over: Partial<NeedsInputNotificationRow> = {}): NeedsInputNotificationRow {
  return {
    sessionId: 'ses_1',
    title: 'Fix the bug',
    kind: 'question',
    raiseId: null,
    prUrl: null,
    organizationId: null,
    previews: 'generic',
    ...over,
  };
}

function deferred() {
  let resolve: () => void = () => {
    throw new Error('deferred resolver used before initialization');
  };
  let reject: (reason?: unknown) => void = () => {
    throw new Error('deferred rejecter used before initialization');
  };
  const promise = new Promise<void>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
}

beforeEach(() => {
  setSignOutActive(false);
  setTelemetrySink(null);
  clearNeedsInputPresentationState();
  mocks.scheduleNotificationAsync.mockReset().mockResolvedValue(undefined);
  mocks.dismissNotificationAsync.mockReset().mockResolvedValue(undefined);
  mocks.getPresentedNotificationsAsync.mockReset().mockResolvedValue([]);
  mocks.getPermissionsAsync.mockReset().mockResolvedValue({ status: 'granted' });
});

describe('notificationIdentifierForSession', () => {
  it('namespaces the identifier so a later result replaces the same notification', () => {
    expect(notificationIdentifierForSession('ses_1')).toBe('needs-input:ses_1');
    expect(notificationIdentifierForSession('ses_1')).not.toBe(
      notificationIdentifierForSession('ses_2')
    );
  });
});

describe('readNeedsInputPresentation', () => {
  it('drops the marker but keeps the planner row when the OS no longer holds it', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });

    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('absent');

    // The marker is cleared, so the next read answers without asking the OS
    // again, but the planner still remembers the row it presented.
    mocks.getPresentedNotificationsAsync.mockClear();
    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('absent');
    expect(mocks.getPresentedNotificationsAsync).not.toHaveBeenCalled();
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: false });
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([]);
  });

  it('reports unknown when the OS cannot be asked, keeping the marker', async () => {
    await applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] });
    mocks.getPresentedNotificationsAsync.mockRejectedValue(new Error('shade unavailable'));

    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('unknown');

    mocks.getPresentedNotificationsAsync.mockResolvedValue([
      { request: { identifier: notificationIdentifierForSession('ses_1') } },
    ]);
    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('presented');
  });

  it('does not treat an in-flight optimistic post as presented or clear it', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow({ previews: 'full' });
    commitNeedsInputPlan({ publish: [row], dismiss: [] });
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();

    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('absent');
    expect(mocks.getPresentedNotificationsAsync).not.toHaveBeenCalled();
    expect(getPostedNeedsInputRows()).toEqual([row]);

    mocks.getPresentedNotificationsAsync.mockResolvedValue([
      { request: { identifier: notificationIdentifierForSession('ses_1') } },
    ]);
    post.resolve();
    await pending;
    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('presented');
  });

  it('keeps a newer replacement when an older OS read sees it absent', async () => {
    let resolveOsRead: (value: unknown[]) => void = () => undefined;
    await applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] });
    mocks.getPresentedNotificationsAsync.mockReturnValue(
      new Promise(resolve => {
        resolveOsRead = resolve;
      })
    );
    const reading = readNeedsInputPresentation('ses_1');
    await flushMicrotasks();

    clearPostedNeedsInputNotification('ses_1');
    const replacement = notifiedRow({ title: 'Newer raise' });
    commitNeedsInputPlan({ publish: [replacement], dismiss: [] });
    resolveOsRead([]);

    await expect(reading).resolves.toBe('absent');
    expect(getPostedNeedsInputRows()).toEqual([replacement]);
  });

  it('drops just the marker on a clear and the whole row on a dismissal', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    clearPostedNeedsInputNotification('ses_1');
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: false });
    expect(getPostedNeedsInputRows()).toEqual([row]);
    expect(await readNeedsInputPresentation('ses_1')).toBe('absent');

    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await applyNeedsInputNotifications({
      publish: [],
      dismiss: ['needs-input:ses_1'],
      updates: [],
    });
    expect(getPostedNeedsInputRows()).toEqual([]);
  });

  it('does not let an older publish or reconcile write across an account boundary', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow({ previews: 'full' });
    const commit = commitNeedsInputPlan({ publish: [row], dismiss: [] });
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();
    clearNeedsInputPresentationState();
    post.resolve();
    await pending;
    expect(getPostedNeedsInputRows()).toEqual([]);
    reconcileNeedsInputPlan(
      commit,
      { publish: [row], dismiss: [] },
      { published: [], dismissed: [] }
    );
    expect(getPostedNeedsInputRows()).toEqual([]);
  });

  it('clears a deferred dismiss+repost row when the post is skipped or fails', async () => {
    mocks.getPermissionsAsync.mockResolvedValue({ status: 'denied' });
    const row = notifiedRow();
    commitNeedsInputPlan({ publish: [row], dismiss: ['needs-input:ses_1'] });
    await applyNeedsInputNotifications({
      publish: [row],
      dismiss: ['needs-input:ses_1'],
      updates: [],
    });
    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
  });

  it('keeps the staged row on a successful dismiss+repost', async () => {
    const row = notifiedRow({ kind: 'permission' });
    commitNeedsInputPlan({ publish: [row], dismiss: ['needs-input:ses_1'] });
    await applyNeedsInputNotifications({
      publish: [row],
      dismiss: ['needs-input:ses_1'],
      updates: [],
    });
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: true });
  });

  it('restores the exact prior unposted entry when a replacement post fails', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    clearPostedNeedsInputNotification('ses_1');
    const prior = getPostedNeedsInputEntry('ses_1');
    expect(prior).toEqual({ row, posted: false });
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('schedule failed'));
    const replacement = notifiedRow({ kind: 'permission' });
    const plan = { publish: [replacement], dismiss: [], updates: ['ses_1'] };
    const commit = commitNeedsInputPlan(plan);

    const result = await applyNeedsInputNotifications(plan);
    reconcileNeedsInputPlan(commit, plan, result);

    expect(getPostedNeedsInputEntry('ses_1')).toBe(prior);
  });

  it('drops a newer raise row when a stale raise is cleared', async () => {
    const newer = notifiedRow({ raiseId: 'raise-2', kind: 'permission' });
    await applyNeedsInputNotifications({ publish: [newer], dismiss: [], updates: [] });

    clearPostedNeedsInputNotification('ses_1', 'raise-1');

    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          statusUpdatedAt: 'raise-2',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([newer]);
    expect(plan.updates).toEqual([]);
  });

  it('keeps the planner row when the cleared raise matches the stored row', async () => {
    const newer = notifiedRow({ raiseId: 'raise-2', kind: 'permission' });
    await applyNeedsInputNotifications({ publish: [newer], dismiss: [], updates: [] });

    clearPostedNeedsInputNotification('ses_1', 'raise-2');

    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: newer, posted: false });
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          statusUpdatedAt: 'raise-2',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([]);
  });

  it('confirms an in-place update that lands after an OS-absent read cleared its marker', async () => {
    const previous = notifiedRow({ prUrl: null });
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const replacement = notifiedRow({
      prUrl: 'https://github.com/org/repo/pull/7',
      previews: 'full',
    });
    const plan = { publish: [replacement], dismiss: [], updates: ['ses_1'] };
    commitNeedsInputPlan(plan);
    const pending = applyNeedsInputNotifications(plan);
    await flushMicrotasks();

    mocks.getPresentedNotificationsAsync.mockResolvedValue([]);
    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('absent');
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: replacement, posted: false });

    post.resolve();
    const result = await pending;

    expect(result.published).toEqual([replacement]);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: replacement, posted: true });
  });

  it('does not drop a deferred dismiss+repost row converted by an external clear', async () => {
    const row = notifiedRow({ kind: 'permission' });
    const plan = { publish: [row], dismiss: ['needs-input:ses_1'], updates: [] };
    commitNeedsInputPlan(plan);
    const dismissal = deferred();
    mocks.dismissNotificationAsync.mockReturnValue(dismissal.promise);
    const pending = applyNeedsInputNotifications(plan);
    await flushMicrotasks();

    clearPostedNeedsInputNotification('ses_1');
    dismissal.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: false });
  });

  it('does not restore a failed re-publish cleared while apply was in flight', async () => {
    const previous = notifiedRow({ prUrl: null });
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const replacement = notifiedRow({
      prUrl: 'https://github.com/org/repo/pull/7',
      previews: 'full',
    });
    const plan = { publish: [replacement], dismiss: [], updates: [] };
    const commit = commitNeedsInputPlan(plan);
    const pending = applyNeedsInputNotifications(plan);
    await flushMicrotasks();

    clearPostedNeedsInputNotification('ses_1');
    post.reject(new Error('permission revoked'));
    await pending;
    reconcileNeedsInputPlan(commit, plan, { published: [], dismissed: [] });
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: replacement, posted: false });
  });

  it('keeps the confirmed marker while an in-place update replaces a posted row', async () => {
    const previous = notifiedRow({ prUrl: null });
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    const replacement = notifiedRow({
      prUrl: 'https://github.com/org/repo/pull/7',
      previews: 'full',
    });

    commitNeedsInputPlan({ publish: [replacement], dismiss: [], updates: ['ses_1'] });
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: replacement, posted: true });

    mocks.getPresentedNotificationsAsync.mockResolvedValue([
      { request: { identifier: notificationIdentifierForSession('ses_1') } },
    ]);
    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('presented');
  });

  it('does not let an older dismissal clear a newer row staged while it was in flight', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    const dismissal = deferred();
    mocks.dismissNotificationAsync.mockReturnValue(dismissal.promise);
    const pending = applyNeedsInputNotifications({
      publish: [],
      dismiss: [notificationIdentifierForSession('ses_1')],
      updates: [],
    });
    await flushMicrotasks();

    const newer = notifiedRow({ kind: 'permission' });
    commitNeedsInputPlan({ publish: [newer], dismiss: [], updates: [] });
    dismissal.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: newer, posted: false });
  });

  it('does not resurrect a marker or dismiss a result when a publish settles after an external clear', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow();
    const plan = { publish: [row], dismiss: [], updates: [] };
    commitNeedsInputPlan(plan);
    const pending = applyNeedsInputNotifications({ ...plan, updates: [] });
    await flushMicrotasks();

    clearPostedNeedsInputNotification('ses_1');
    post.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: false });
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
  });

  it('preserves the previous posted entry when a standalone replacement is skipped', async () => {
    const previous = notifiedRow();
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    mocks.getPermissionsAsync.mockResolvedValue({ status: 'denied' });
    const replacement = notifiedRow({ kind: 'permission' });

    await applyNeedsInputNotifications({
      publish: [replacement],
      dismiss: [],
      updates: ['ses_1'],
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: previous, posted: true });
    expect(getPostedNeedsInputRows()).toEqual([previous]);
  });

  it('preserves the previous posted entry when a standalone replacement fails to schedule', async () => {
    const previous = notifiedRow();
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('permission revoked'));
    const replacement = notifiedRow({ kind: 'permission' });

    const result = await applyNeedsInputNotifications({
      publish: [replacement],
      dismiss: [],
      updates: ['ses_1'],
    });

    expect(result.published).toEqual([]);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: previous, posted: true });
    expect(getPostedNeedsInputRows()).toEqual([previous]);
  });

  it('does not publish a row dropped between its commit and apply', async () => {
    const row = notifiedRow();
    const plan = { publish: [row], dismiss: [], updates: [] };
    const commit = commitNeedsInputPlan(plan);
    dropPostedNeedsInputNotification('ses_1');

    const result = await applyNeedsInputNotifications(plan);

    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(result.published).toEqual([]);
    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
    reconcileNeedsInputPlan(commit, plan, result);
    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
  });

  it('does not let an older dismissal clear the same row re-staged after a drop', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    const dismissal = deferred();
    mocks.dismissNotificationAsync.mockReturnValue(dismissal.promise);
    const pending = applyNeedsInputNotifications({
      publish: [],
      dismiss: [notificationIdentifierForSession('ses_1')],
      updates: [],
    });
    await flushMicrotasks();

    dropPostedNeedsInputNotification('ses_1');
    commitNeedsInputPlan({ publish: [row], dismiss: [], updates: [] });
    dismissal.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row, posted: false });
  });

  it('does not resurrect a dropped row when a publish settles after a dismissal', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow();
    const plan = { publish: [row], dismiss: [], updates: [] };
    commitNeedsInputPlan(plan);
    const pending = applyNeedsInputNotifications({ ...plan, updates: [] });
    await flushMicrotasks();

    dropPostedNeedsInputNotification('ses_1');
    post.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith(
      notificationIdentifierForSession('ses_1')
    );
  });

  it('replaces an externally cleared row with a new raise', async () => {
    const first = notifiedRow({ raiseId: 'raise-1' });
    await applyNeedsInputNotifications({ publish: [first], dismiss: [], updates: [] });
    clearPostedNeedsInputNotification('ses_1');
    const next = notifiedRow({ raiseId: 'raise-2', kind: 'permission' });

    await applyNeedsInputNotifications({ publish: [next], dismiss: [], updates: [] });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: next, posted: true });
  });

  it('does not let a stale apply overwrite a newer in-place update', async () => {
    const older = notifiedRow({ prUrl: null });
    await applyNeedsInputNotifications({ publish: [older], dismiss: [], updates: [] });
    const newer = notifiedRow({ prUrl: 'https://github.com/org/repo/pull/7', previews: 'full' });
    commitNeedsInputPlan({ publish: [newer], dismiss: [], updates: ['ses_1'] });

    await applyNeedsInputNotifications({ publish: [older], dismiss: [], updates: ['ses_1'] });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: newer, posted: true });
  });

  it('keeps the previous row posted when an in-place update fails', async () => {
    const previous = notifiedRow();
    await applyNeedsInputNotifications({ publish: [previous], dismiss: [], updates: [] });
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('schedule failed'));
    const replacement = notifiedRow({ kind: 'permission' });
    const plan = { publish: [replacement], dismiss: [], updates: ['ses_1'] };
    const commit = commitNeedsInputPlan(plan);

    const result = await applyNeedsInputNotifications(plan);
    reconcileNeedsInputPlan(commit, plan, result);

    expect(result.published).toEqual([]);
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: previous, posted: true });
  });

  it('completes a dismissal when the marker is cleared while it is in flight', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    markNeedsInputReplyResult('ses_1', 'fcm-remote-1');
    const dismissal = deferred();
    mocks.dismissNotificationAsync.mockReturnValue(dismissal.promise);
    const pending = applyNeedsInputNotifications({
      publish: [],
      dismiss: [notificationIdentifierForSession('ses_1')],
      updates: [],
    });
    await flushMicrotasks();

    clearPostedNeedsInputNotification('ses_1');
    dismissal.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('fcm-remote-1');
  });

  it('completes a dismissal when an OS-absent read clears the marker while it is in flight', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    markNeedsInputReplyResult('ses_1', 'fcm-remote-1');
    const dismissal = deferred();
    mocks.dismissNotificationAsync.mockReturnValue(dismissal.promise);
    const pending = applyNeedsInputNotifications({
      publish: [],
      dismiss: [notificationIdentifierForSession('ses_1')],
      updates: [],
    });
    await flushMicrotasks();

    await expect(readNeedsInputPresentation('ses_1')).resolves.toBe('absent');
    dismissal.resolve();
    await pending;

    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('fcm-remote-1');
  });

  it('dismisses the result and retires the reply result after an answered clear', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    markNeedsInputReplyResult('ses_1', 'fcm-remote-1');
    clearPostedNeedsInputNotification('ses_1');
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    expect(plan.dismiss).toEqual([notificationIdentifierForSession('ses_1')]);
    await applyNeedsInputNotifications(plan);

    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([
      [notificationIdentifierForSession('ses_1')],
      ['fcm-remote-1'],
    ]);
    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
  });

  it('aborts a publish whose account boundary landed before the schedule', async () => {
    let resolvePermission: (value: { status: string }) => void = () => undefined;
    mocks.getPermissionsAsync.mockReturnValue(
      new Promise<{ status: string }>(resolve => {
        resolvePermission = resolve;
      })
    );
    const row = notifiedRow();
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();

    clearNeedsInputPresentationState();
    resolvePermission({ status: 'granted' });
    await pending;

    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(getPostedNeedsInputRows()).toEqual([]);
  });

  it('dismisses a notification scheduled across an account boundary', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow();
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();

    clearNeedsInputPresentationState();
    post.resolve();
    await pending;

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith(
      notificationIdentifierForSession('ses_1')
    );
    expect(getPostedNeedsInputRows()).toEqual([]);
  });

  it('dismisses an old account notification that lands after the next account only staged its row', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValue(post.promise);
    const row = notifiedRow();
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();

    clearNeedsInputPresentationState();
    const nextAccountRow = notifiedRow({ title: 'Next account' });
    commitNeedsInputPlan({ publish: [nextAccountRow], dismiss: [], updates: [] });
    post.resolve();
    await pending;

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith(
      notificationIdentifierForSession('ses_1')
    );
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: nextAccountRow, posted: false });
  });

  it('does not dismiss the next account’s confirmed notification under the same identifier', async () => {
    const post = deferred();
    mocks.scheduleNotificationAsync.mockReturnValueOnce(post.promise).mockResolvedValue(undefined);
    const row = notifiedRow();
    const pending = applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    await flushMicrotasks();

    clearNeedsInputPresentationState();
    const nextAccountRow = notifiedRow({ title: 'Next account' });
    await applyNeedsInputNotifications({
      publish: [nextAccountRow],
      dismiss: [],
      updates: [],
    });
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: nextAccountRow, posted: true });

    post.resolve();
    await pending;

    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(getPostedNeedsInputEntry('ses_1')).toEqual({ row: nextAccountRow, posted: true });
  });
});

describe('shouldPublishForSession', () => {
  it('publishes while the app is active on another route', () => {
    expect(shouldPublishForSession({ appState: ACTIVE, pathname: AWAY, sessionId: 'ses_1' })).toBe(
      true
    );
  });

  it.each(['background', 'inactive', 'unknown', null, undefined] as const)(
    'withholds while the app is %s and the server push is the carrier',
    appState => {
      expect(shouldPublishForSession({ appState, pathname: AWAY, sessionId: 'ses_1' })).toBe(false);
    }
  );

  it('withholds while that session chat is open', () => {
    for (const pathname of ['/agent-chat/ses_1', '/(app)/agent-chat/ses_1', '/agent-chat/ses_1/']) {
      expect(shouldPublishForSession({ appState: ACTIVE, pathname, sessionId: 'ses_1' })).toBe(
        false
      );
    }
  });

  it('publishes when the router is not mounted', () => {
    expect(shouldPublishForSession({ appState: ACTIVE, pathname: null, sessionId: 'ses_1' })).toBe(
      true
    );
  });
});

describe('planNeedsInputNotifications', () => {
  it('publishes a row transporting into a question', () => {
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({
      publish: [
        {
          sessionId: 'ses_1',
          title: 'Fix the bug',
          kind: 'question',
          raiseId: null,
          prUrl: null,
          organizationId: null,
          previews: 'generic',
        },
      ],
      dismiss: [],
      updates: [],
    });
  });

  it('falls back to the localized untitled copy for a backend default title', () => {
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'New session - 2026-09-22T18:52:16.946Z',
          status: 'question',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([
      {
        sessionId: 'ses_1',
        title: 'Untitled session',
        kind: 'question',
        raiseId: null,
        prUrl: null,
        organizationId: null,
        previews: 'generic',
      },
    ]);
  });

  it('publishes a classified permission with the PR that can be opened', () => {
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [
        makeCached({
          id: 'ses_2',
          title: 'Deploy',
          status: 'permission',
          associatedPr: {
            url: 'https://github.com/org/repo/pull/7',
            number: 7,
            state: 'open',
            title: null,
            headSha: null,
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
            reviewDecision: null,
            reviewDecisionPending: false,
            baseRef: null,
            stackNumber: null,
            stackPosition: null,
            stackSize: null,
            platform: 'github',
            observations: null,
          },
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([
      {
        sessionId: 'ses_2',
        title: 'Deploy',
        kind: 'permission',
        raiseId: null,
        prUrl: 'https://github.com/org/repo/pull/7',
        organizationId: null,
        previews: 'generic',
      },
    ]);
    expect(plan.dismiss).toEqual([]);
  });

  it('does not re-publish a raise it already notified', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [makeCached({ id: 'ses_1', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('re-publishes a still-waiting raise whose associated PR appeared', () => {
    // A raise posted before the PR link reached the cache carries no Open PR
    // control; once the enriched row lands while the raise still waits, the
    // notification must offer the action the session now supports. The same
    // identifier replaces the standing notification in place.
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'question',
          associatedPr: {
            url: 'https://github.com/org/repo/pull/7',
            number: 7,
            state: 'open',
            title: null,
            headSha: null,
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
            reviewDecision: null,
            reviewDecisionPending: false,
            baseRef: null,
            stackNumber: null,
            stackPosition: null,
            stackSize: null,
            platform: 'github',
            observations: null,
          },
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([notifiedRow({ prUrl: 'https://github.com/org/repo/pull/7' })]);
    expect(plan.dismiss).toEqual([]);
  });

  it('re-publishes a still-waiting raise whose kind moved', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ kind: 'question' })],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'permission' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([notifiedRow({ kind: 'permission' })]);
    expect(plan.dismiss).toEqual([]);
  });

  it('remembers the preview choice the notification was posted under', () => {
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: 'full',
    });
    expect(plan.publish).toEqual([notifiedRow({ previews: 'full' })]);
  });

  it('re-publishes in place when the user switches to generic previews', () => {
    // The raise still waits under a notification posted with its title. Turning
    // previews off must take that title off the shade now, not at the next
    // status change — the same identifier, quietly, so no second alert fires.
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ previews: 'full' })],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: 'generic',
    });
    expect(plan.publish).toEqual([notifiedRow({ previews: 'generic' })]);
    expect(plan.dismiss).toEqual([]);
    expect(plan.updates).toEqual(['ses_1']);
  });

  it('re-publishes in place when the user switches to full previews', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ previews: 'generic' })],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: 'full',
    });
    expect(plan.publish).toEqual([notifiedRow({ previews: 'full' })]);
    expect(plan.updates).toEqual(['ses_1']);
  });

  it('reads an unloaded preview preference as generic, so a generic post stands', () => {
    // The server's own default is `generic`; a plan that never saw the row
    // matches that default and does not re-post the same notification on every
    // run.
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: undefined,
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('re-publishes in place when the shown title changes under full previews', () => {
    // The raise first posted while the backend default title stood in; the
    // notification displays that fallback, so the real title must replace it
    // under `full` without waiting for a kind or PR change.
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ title: 'Untitled session', previews: 'full' })],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: 'full',
    });
    expect(plan.publish).toEqual([notifiedRow({ title: 'Fix the bug', previews: 'full' })]);
    expect(plan.updates).toEqual(['ses_1']);
  });

  it('does not re-post on a title change while the generic copy is shown', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ title: 'Untitled session', previews: 'generic' })],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
      previews: 'generic',
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('alerts again when a raise it dismisses is re-posted under a new organization', () => {
    // A raise that moved organization and changed kind lands in both `dismiss`
    // and `publish`. The dismissal removes the standing notification first, so
    // the post that follows is a brand-new alert for a raise the user was never
    // shown — never a quiet in-place replacement of the notification on screen.
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ organizationId: null })],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          organizationId: 'org-a',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.dismiss).toEqual(['needs-input:ses_1']);
    expect(plan.publish).toEqual([notifiedRow({ kind: 'permission', organizationId: 'org-a' })]);
    expect(plan.updates).toEqual([]);
  });

  it('withholds the re-publish while that session chat is open', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'question',
          associatedPr: {
            url: 'https://github.com/org/repo/pull/7',
            number: 7,
            state: 'open',
            title: null,
            headSha: null,
            lastSyncedAt: '2026-01-01T00:00:00.000Z',
            reviewDecision: null,
            reviewDecisionPending: false,
            baseRef: null,
            stackNumber: null,
            stackPosition: null,
            stackSize: null,
            platform: 'github',
            observations: null,
          },
        }),
      ],
      pathname: '/agent-chat/ses_1',
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('dismisses a raise that left needs-input', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [makeCached({ id: 'ses_1', status: 'running' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] });
  });

  it('dismisses a raise whose row disappeared', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [makeCached({ id: 'ses_other', status: 'running' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] });
  });

  it('dismisses a raise that changed organization without re-posting it', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ organizationId: null })],
      next: [makeCached({ id: 'ses_1', status: 'question', organizationId: 'org-a' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] });
  });

  it('keeps a still-waiting raise when the gate only withholds the post', () => {
    for (const input of [
      { pathname: AWAY, appState: 'background' as const },
      { pathname: '/agent-chat/ses_1', appState: 'active' as const },
    ]) {
      expect(
        planNeedsInputNotifications({
          previous: [notifiedRow()],
          next: [makeCached({ id: 'ses_1', status: 'question' })],
          attentionEnabled: true,
          ...input,
        })
      ).toEqual({ publish: [], dismiss: [], updates: [] });
    }
  });

  it('posts nothing while the agentAttention preference is off', () => {
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [makeCached({ id: 'ses_1', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: false,
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('dismisses a raise already on screen when agentAttention is turned off', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow(), notifiedRow({ sessionId: 'ses_2', kind: 'permission' })],
      next: [
        makeCached({ id: 'ses_1', status: 'question' }),
        makeCached({ id: 'ses_2', status: 'permission' }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: false,
    });
    expect(plan).toEqual({
      publish: [],
      dismiss: ['needs-input:ses_1', 'needs-input:ses_2'],
      updates: [],
    });
  });

  it('withholds posting, and keeps what is posted, until the preference row loads', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow(), notifiedRow({ sessionId: 'ses_gone', kind: 'permission' })],
      next: [makeCached({ id: 'ses_1', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: undefined,
    });
    expect(plan).toEqual({ publish: [], dismiss: [], updates: [] });
  });

  it('signs out even while the preference row has not loaded', () => {
    setSignOutActive(true);
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [makeCached({ id: 'ses_1', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: undefined,
    });
    expect(plan).toEqual({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] });
  });

  it('dismisses every posted identifier on sign-out and posts nothing', () => {
    setSignOutActive(true);
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow(), notifiedRow({ sessionId: 'ses_2', kind: 'permission' })],
      next: [makeCached({ id: 'ses_1', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({
      publish: [],
      dismiss: ['needs-input:ses_1', 'needs-input:ses_2'],
      updates: [],
    });
  });

  it('posts nothing and dismisses the stale identifier when no row needs input', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan).toEqual({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] });
  });
});

describe('applyNeedsInputNotifications', () => {
  it('dismisses identifiers first, then posts each raise', async () => {
    const order: string[] = [];
    mocks.dismissNotificationAsync.mockImplementation((identifier: string) => {
      order.push(`dismiss:${identifier}`);
    });
    mocks.scheduleNotificationAsync.mockImplementation((request: { identifier: string }) => {
      order.push(`post:${request.identifier}`);
    });

    await applyNeedsInputNotifications({
      publish: [notifiedRow(), notifiedRow({ sessionId: 'ses_2', kind: 'permission' })],
      dismiss: ['needs-input:ses_old'],
      updates: [],
    });

    expect(order).toEqual([
      'dismiss:needs-input:ses_old',
      'post:needs-input:ses_1',
      'post:needs-input:ses_2',
    ]);
  });

  it('posts the shared category, channel, payload and time-sensitive level', async () => {
    const raiseId = '2026-09-18T21:00:00.000Z';
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ title: 'Fix the bug', previews: 'full', raiseId })],
      dismiss: [],
      updates: [],
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: 'Agent needs input',
        data: {
          type: 'cloud_agent_session',
          cliSessionId: 'ses_1',
          category: 'attention',
          attentionKind: 'question',
          raiseId,
        },
        categoryIdentifier: 'kilo-needs-input:question',
        interruptionLevel: 'timeSensitive',
      },
      trigger: { channelId: 'needs-input' },
    });
  });

  it('posts the shared generic copy unless the user chose full previews', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ title: 'Fix the bug', previews: 'generic' })],
      dismiss: [],
      updates: [],
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { title: string; body: string; data: Record<string, unknown> } },
    ];
    // The same copy the server push sends in the same mode.
    expect(request.content.title).toBe('Kilo');
    expect(request.content.body).toBe('Your agent session has an update');
    expect(JSON.stringify(request.content)).not.toContain('Fix the bug');
  });

  it('derives the -pr category and payload from the session PR', async () => {
    await applyNeedsInputNotifications({
      publish: [
        notifiedRow({
          kind: 'permission',
          raiseId: '2026-09-18T21:00:00.000Z',
          prUrl: 'https://github.com/org/repo/pull/7',
        }),
      ],
      dismiss: [],
      updates: [],
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          data: expect.objectContaining({ prUrl: 'https://github.com/org/repo/pull/7' }),
          categoryIdentifier: 'kilo-needs-input:permission-pr',
        }),
      })
    );
  });

  it('carries the raise the row presents into the posted payload', async () => {
    const raiseId = '2026-09-18T21:00:00.000Z';
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          statusUpdatedAt: raiseId,
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([notifiedRow({ kind: 'permission', raiseId })]);

    await applyNeedsInputNotifications(plan);

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: Record<string, unknown> } },
    ];
    // The posted actions answer the raise this notification presents.
    expect(request.content.data.raiseId).toBe(raiseId);
  });

  it('omits the raise and actionable category from an undated notification', async () => {
    await applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: Record<string, unknown>; categoryIdentifier?: string } },
    ];
    expect(request.content.data).not.toHaveProperty('raiseId');
    expect(request.content).not.toHaveProperty('categoryIdentifier');
  });

  it('omits the raise and actionable category from a stored row with a blank raise id', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ raiseId: '   ', prUrl: 'https://github.com/org/repo/pull/7' })],
      dismiss: [],
      updates: [],
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: Record<string, unknown>; categoryIdentifier?: string } },
    ];
    expect(request.content.data).not.toHaveProperty('raiseId');
    expect(request.content).not.toHaveProperty('categoryIdentifier');
  });

  it('normalizes a blank statusUpdatedAt to no raise', () => {
    for (const statusUpdatedAt of ['', '   ']) {
      const plan = planNeedsInputNotifications({
        previous: [],
        next: [
          makeCached({
            id: 'ses_1',
            title: 'Fix the bug',
            status: 'question',
            statusUpdatedAt,
          }),
        ],
        pathname: AWAY,
        appState: ACTIVE,
        attentionEnabled: true,
      });
      expect(plan.publish).toEqual([notifiedRow()]);
    }
  });

  it('adds the raise and actionable category quietly when the raise id arrives', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow()],
      dismiss: [],
      updates: [],
    });
    mocks.scheduleNotificationAsync.mockClear();
    const raiseId = '2026-09-18T21:00:00.000Z';
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'question',
          statusUpdatedAt: raiseId,
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([notifiedRow({ raiseId })]);
    expect(plan.updates).toEqual(['ses_1']);

    await applyNeedsInputNotifications(plan);

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        identifier: 'needs-input:ses_1',
        content: expect.objectContaining({
          data: expect.objectContaining({ raiseId }),
          categoryIdentifier: 'kilo-needs-input:question',
          sound: false,
        }),
      })
    );
  });

  it('removes the raise and actionable category when a raise becomes undated', async () => {
    const raiseId = '2026-09-18T21:00:00.000Z';
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ raiseId })],
      dismiss: [],
      updates: [],
    });
    mocks.scheduleNotificationAsync.mockClear();
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.publish).toEqual([notifiedRow()]);
    expect(plan.updates).toEqual(['ses_1']);

    await applyNeedsInputNotifications(plan);

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: Record<string, unknown>; categoryIdentifier?: string; sound?: boolean } },
    ];
    expect(request.content.data).not.toHaveProperty('raiseId');
    expect(request.content).not.toHaveProperty('categoryIdentifier');
    expect(request.content.sound).toBe(false);
  });

  it('re-posts the standing notification when the row presents a new raise', () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ raiseId: '2026-09-18T21:00:00.000Z' })],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'question',
          statusUpdatedAt: '2026-09-18T21:05:00.000Z',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    expect(plan.publish).toEqual([notifiedRow({ raiseId: '2026-09-18T21:05:00.000Z' })]);
    expect(plan.updates).toEqual(['ses_1']);
  });

  it('re-posts an already-posted raise quietly so a status change never alerts again', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ raiseId: '2026-09-18T21:00:00.000Z' })],
      dismiss: [],
      updates: [],
    });
    mocks.scheduleNotificationAsync.mockClear();
    const plan = planNeedsInputNotifications({
      previous: getPostedNeedsInputRows(),
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          statusUpdatedAt: '2026-09-18T21:05:00.000Z',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    expect(plan.updates).toEqual(['ses_1']);

    await applyNeedsInputNotifications(plan);

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          categoryIdentifier: 'kilo-needs-input:permission',
          sound: false,
        }),
      })
    );
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.not.objectContaining({ interruptionLevel: 'timeSensitive' }),
      })
    );
  });

  it('keeps the time-sensitive level and the platform sound on a first post', async () => {
    // No `updates` entry: nothing is replaced, so the raise is new information
    // and must alert at the time-sensitive level with the platform's own sound.
    await applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ interruptionLevel: 'timeSensitive' }),
      })
    );
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.not.objectContaining({ sound: false }),
      })
    );
  });

  it('keeps the time-sensitive level when a changed raise replaces a cleared row', async () => {
    const row = notifiedRow();
    await applyNeedsInputNotifications({ publish: [row], dismiss: [], updates: [] });
    clearPostedNeedsInputNotification('ses_1');
    const changed = notifiedRow({ kind: 'permission' });
    const plan = {
      publish: [changed],
      dismiss: [],
      updates: ['ses_1'],
    };
    commitNeedsInputPlan(plan);

    await applyNeedsInputNotifications(plan);

    expect(mocks.scheduleNotificationAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ interruptionLevel: 'timeSensitive' }),
      })
    );
    expect(mocks.scheduleNotificationAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.not.objectContaining({ sound: false }),
      })
    );
  });

  it('does not silence a re-post the same plan dismissed', async () => {
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow({ organizationId: null })],
      next: [
        makeCached({
          id: 'ses_1',
          title: 'Fix the bug',
          status: 'permission',
          organizationId: 'org-a',
        }),
      ],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    await applyNeedsInputNotifications(plan);

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('needs-input:ses_1');
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        identifier: 'needs-input:ses_1',
        content: expect.not.objectContaining({ sound: false }),
      })
    );
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ interruptionLevel: 'timeSensitive' }),
      })
    );
  });

  it("retires a reply's result left under a push's identifier when the raise ends", async () => {
    markNeedsInputReplyResult('ses_1', 'fcm-remote-1');
    const plan = planNeedsInputNotifications({
      previous: [notifiedRow()],
      next: [],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    await applyNeedsInputNotifications(plan);

    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([
      ['needs-input:ses_1'],
      ['fcm-remote-1'],
    ]);
  });

  it("retires a reply's result before a later raise of the same session is posted", async () => {
    markNeedsInputReplyResult('ses_1', 'fcm-remote-1');
    const plan = planNeedsInputNotifications({
      previous: [],
      next: [makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' })],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    await applyNeedsInputNotifications(plan);

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('fcm-remote-1');
    expect(mocks.dismissNotificationAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.scheduleNotificationAsync.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('alerts again once the raise was dismissed and comes back', async () => {
    const raise = makeCached({ id: 'ses_1', title: 'Fix the bug', status: 'question' });
    const first = planNeedsInputNotifications({
      previous: [],
      next: [raise],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });
    await applyNeedsInputNotifications(first);
    await applyNeedsInputNotifications(
      planNeedsInputNotifications({
        previous: first.publish,
        next: [],
        pathname: AWAY,
        appState: ACTIVE,
        attentionEnabled: true,
      })
    );
    const back = planNeedsInputNotifications({
      previous: [],
      next: [raise],
      pathname: AWAY,
      appState: ACTIVE,
      attentionEnabled: true,
    });

    expect(back.updates).toEqual([]);
    await applyNeedsInputNotifications(back);

    expect(mocks.scheduleNotificationAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ content: expect.not.objectContaining({ sound: false }) })
    );
  });

  it('carries the organization on the posted raise so a tap switches context', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ organizationId: 'org-a' })],
      dismiss: [],
      updates: [],
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          data: expect.objectContaining({ organizationId: 'org-a' }),
        }),
      })
    );
  });

  it('omits organizationId from a Personal raise so the absent key switches nothing', async () => {
    await applyNeedsInputNotifications({
      publish: [notifiedRow({ organizationId: null })],
      dismiss: [],
      updates: [],
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: Record<string, unknown> } },
    ];
    expect(request.content.data).not.toHaveProperty('organizationId');
  });

  it('reports and swallows a rejected schedule so the mount never crashes', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('permission revoked'));

    await expect(
      applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] })
    ).resolves.toEqual({ published: [], dismissed: [] });
    expect(events).toHaveLength(1);
    expect(events[0]?.tags?.['error.operation']).toBe('needs_input_publish');
  });

  it('skips the post without a report when notifications are not allowed', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.getPermissionsAsync.mockResolvedValue({ status: 'denied' });

    await expect(
      applyNeedsInputNotifications({
        publish: [notifiedRow()],
        dismiss: ['needs-input:ses_old'],
        updates: [],
      })
    ).resolves.toEqual({ published: [], dismissed: ['needs-input:ses_old'] });
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('reports a failed permission read and skips the post', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.getPermissionsAsync.mockRejectedValue(new Error('no module'));

    await expect(
      applyNeedsInputNotifications({ publish: [notifiedRow()], dismiss: [], updates: [] })
    ).resolves.toEqual({ published: [], dismissed: [] });
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]?.tags?.['error.operation']).toBe('needs_input_publish');
  });

  it('reports and swallows a rejected dismissal', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.dismissNotificationAsync.mockRejectedValue(new Error('no presenter'));

    await expect(
      applyNeedsInputNotifications({ publish: [], dismiss: ['needs-input:ses_1'], updates: [] })
    ).resolves.toEqual({ published: [], dismissed: [] });
    expect(events).toHaveLength(1);
    expect(events[0]?.tags?.['error.operation']).toBe('needs_input_dismiss');
  });

  it('names only the operations that actually landed', async () => {
    const row = notifiedRow();
    mocks.scheduleNotificationAsync.mockResolvedValue(undefined);
    mocks.dismissNotificationAsync.mockRejectedValue(new Error('no presenter'));

    await expect(
      applyNeedsInputNotifications({
        publish: [row],
        dismiss: ['needs-input:ses_old'],
        updates: [],
      })
    ).resolves.toEqual({ published: [row], dismissed: [] });
  });

  it('runs dismissals and publications concurrently within the phase barrier', async () => {
    const dismissA = deferred();
    const dismissB = deferred();
    const dismissByIdentifier = new Map<string, Promise<void>>([
      ['needs-input:ses_old_a', dismissA.promise],
      ['needs-input:ses_old_b', dismissB.promise],
    ]);
    mocks.dismissNotificationAsync.mockImplementation((identifier: string) =>
      dismissByIdentifier.get(identifier)
    );
    const postA = deferred();
    const postB = deferred();
    const postByIdentifier = new Map<string, Promise<void>>([
      ['needs-input:ses_1', postA.promise],
      ['needs-input:ses_2', postB.promise],
    ]);
    mocks.scheduleNotificationAsync.mockImplementation((request: { identifier: string }) =>
      postByIdentifier.get(request.identifier)
    );
    const rowA = notifiedRow({ previews: 'full' });
    const rowB = notifiedRow({ sessionId: 'ses_2', previews: 'full' });

    const pending = applyNeedsInputNotifications({
      publish: [rowA, rowB],
      dismiss: ['needs-input:ses_old_a', 'needs-input:ses_old_b'],
      updates: [],
    });
    await flushMicrotasks();

    // Both dismissals are in flight before either settles, and no post starts
    // while any dismissal remains pending.
    expect(mocks.dismissNotificationAsync.mock.calls).toHaveLength(2);
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();

    // Resolving out of order still holds the publication barrier until every
    // dismissal settles.
    dismissB.resolve();
    await flushMicrotasks();
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    dismissA.resolve();
    await flushMicrotasks();

    expect(mocks.scheduleNotificationAsync.mock.calls).toHaveLength(2);
    // Publications also overlap; resolve out of order to pin plan-order results.
    postB.resolve();
    await flushMicrotasks();
    postA.resolve();

    await expect(pending).resolves.toEqual({
      published: [rowA, rowB],
      dismissed: ['needs-input:ses_old_a', 'needs-input:ses_old_b'],
    });
  });

  it('waits for a dismissal before posting the same session and isolates failures', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const dismissOld = deferred();
    const dismissSameSession = deferred();
    const dismissByIdentifier = new Map<string, Promise<void>>([
      ['needs-input:ses_old', dismissOld.promise],
      ['needs-input:ses_1', dismissSameSession.promise],
    ]);
    mocks.dismissNotificationAsync.mockImplementation((identifier: string) => {
      const pending = dismissByIdentifier.get(identifier);
      return pending ?? Promise.resolve();
    });
    const postA = deferred();
    const postB = deferred();
    const postByIdentifier = new Map<string, Promise<void>>([
      ['needs-input:ses_1', postA.promise],
      ['needs-input:ses_3', postB.promise],
    ]);
    mocks.scheduleNotificationAsync.mockImplementation((request: { identifier: string }) =>
      postByIdentifier.get(request.identifier)
    );
    const rowA = notifiedRow({ previews: 'full' });
    const rowB = notifiedRow({ sessionId: 'ses_3', previews: 'full' });
    const repost = notifiedRow({ sessionId: 'ses_1', kind: 'permission', previews: 'full' });

    const pending = applyNeedsInputNotifications({
      publish: [rowA, rowB],
      dismiss: ['needs-input:ses_old', 'needs-input:ses_1'],
      updates: [],
    });
    await flushMicrotasks();
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();

    dismissOld.reject(new Error('no presenter'));
    dismissSameSession.resolve();
    await flushMicrotasks();
    expect(mocks.scheduleNotificationAsync.mock.calls).toHaveLength(2);

    postA.resolve();
    postB.reject(new Error('permission revoked'));

    await expect(pending).resolves.toEqual({
      published: [rowA],
      dismissed: ['needs-input:ses_1'],
    });
    expect(events.map(event => event.tags?.['error.operation'])).toEqual([
      'needs_input_dismiss',
      'needs_input_publish',
    ]);

    // A plan that dismisses and reposts the same session still posts after the
    // dismissal barrier and alerts again because the dismissal landed.
    mocks.dismissNotificationAsync.mockImplementation(() => Promise.resolve());
    mocks.scheduleNotificationAsync.mockImplementation(() => Promise.resolve());
    mocks.dismissNotificationAsync.mockClear();
    mocks.scheduleNotificationAsync.mockClear();
    await applyNeedsInputNotifications({
      publish: [repost],
      dismiss: ['needs-input:ses_1'],
      updates: [],
    });
    expect(mocks.dismissNotificationAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.scheduleNotificationAsync.mock.invocationCallOrder[0] ?? 0
    );
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.not.objectContaining({ sound: false }) })
    );
  });

  it('does not check notification permission when nothing is published', async () => {
    await applyNeedsInputNotifications({
      publish: [],
      dismiss: ['needs-input:ses_old'],
      updates: [],
    });

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('needs-input:ses_old');
    expect(mocks.getPermissionsAsync).not.toHaveBeenCalled();
  });
});

describe('reconcileNotifiedAfterApply', () => {
  it('keeps a failed dismissal so the next plan retries it', () => {
    const row = notifiedRow();
    const plan = { publish: [], dismiss: [notificationIdentifierForSession(row.sessionId)] };
    // The optimistic commit already removed the row.
    expect(
      reconcileNotifiedAfterApply([], {
        plan,
        dropped: [row],
        result: { published: [], dismissed: [] },
      })
    ).toEqual([row]);
  });

  it('drops a failed post so the next plan re-posts it', () => {
    const row = notifiedRow();
    const plan = { publish: [row], dismiss: [] };
    // The optimistic commit already added the row.
    expect(
      reconcileNotifiedAfterApply([row], {
        plan,
        dropped: [],
        result: { published: [], dismissed: [] },
      })
    ).toEqual([]);
  });

  it('keeps a successful post and a successful dismissal', () => {
    const posted = notifiedRow();
    const dismissed = notifiedRow({ sessionId: 'ses_old' });
    const plan = {
      publish: [posted],
      dismiss: [notificationIdentifierForSession(dismissed.sessionId)],
    };
    expect(
      reconcileNotifiedAfterApply([posted], {
        plan,
        dropped: [dismissed],
        result: {
          published: [posted],
          dismissed: [notificationIdentifierForSession(dismissed.sessionId)],
        },
      })
    ).toEqual([posted]);
  });

  it('restores the replaced row when its re-publish failed', () => {
    const previous = notifiedRow({ prUrl: null });
    const replacement = notifiedRow({ prUrl: 'https://github.com/org/repo/pull/7' });
    const plan = { publish: [replacement], dismiss: [] };
    // The optimistic commit replaced the old row with the new shape, which then
    // failed to post; the old notification still carries the session's
    // identifier, so the previous row must stay dismissible in the memory.
    expect(
      reconcileNotifiedAfterApply([replacement], {
        plan,
        dropped: [previous],
        result: { published: [], dismissed: [] },
      })
    ).toEqual([previous]);
  });

  it('does not restore a replaced row whose dismissal landed and post did not', () => {
    const previous = notifiedRow({ prUrl: null });
    const replacement = notifiedRow({ prUrl: 'https://github.com/org/repo/pull/7' });
    const identifier = notificationIdentifierForSession(previous.sessionId);
    const plan = { publish: [replacement], dismiss: [identifier] };
    // The dismissal removed the old notification; the failed replacement post
    // left nothing on screen, so nothing is remembered.
    expect(
      reconcileNotifiedAfterApply([replacement], {
        plan,
        dropped: [previous],
        result: { published: [], dismissed: [identifier] },
      })
    ).toEqual([]);
  });
});

describe('notification locale catalog loading', () => {
  afterEach(() => {
    vi.doUnmock('@kilocode/notifications/i18n');
    vi.resetModules();
  });

  it('defers loading the push catalogs until generic previews are published', async () => {
    let evaluated = false;
    vi.resetModules();
    vi.doMock('@kilocode/notifications/i18n', () => {
      evaluated = true;
      return {
        genericPushContentForPushData: vi.fn(() => ({
          title: 'Generic title',
          body: 'Generic body',
        })),
      };
    });

    const module = await import('./needs-input-notification');
    expect(evaluated).toBe(false);

    await module.dismissNeedsInputNotification('ses_1');
    expect(evaluated).toBe(false);

    await module.applyNeedsInputNotifications({
      publish: [notifiedRow({ title: 'Fix the bug', previews: 'full' })],
      dismiss: [],
      updates: [],
    });
    expect(evaluated).toBe(false);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Fix the bug', body: 'Agent needs input' }),
      })
    );

    mocks.scheduleNotificationAsync.mockClear();
    await module.applyNeedsInputNotifications({
      publish: [notifiedRow({ title: 'Fix the bug', previews: 'generic' })],
      dismiss: [],
      updates: [],
    });
    expect(evaluated).toBe(true);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Generic title', body: 'Generic body' }),
      })
    );
  });

  it('reports and swallows a failed push catalog load so the post is skipped', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/notifications/i18n', () => {
      throw new Error('catalog missing');
    });
    const sink = await import('@/lib/telemetry/error-sink');
    const events: TelemetryEvent[] = [];
    sink.setTelemetrySink(event => {
      events.push(event);
    });
    mocks.scheduleNotificationAsync.mockClear();

    const module = await import('./needs-input-notification');
    await expect(
      module.applyNeedsInputNotifications({
        publish: [notifiedRow({ title: 'Fix the bug', previews: 'generic' })],
        dismiss: [],
        updates: [],
      })
    ).resolves.toEqual({ published: [], dismissed: [] });
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]?.tags?.['error.operation']).toBe('needs_input_publish');
  });
});
