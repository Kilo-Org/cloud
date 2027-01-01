/* eslint-disable max-lines, eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- cohesive approval lifecycle suite; native watchdog contracts read the worker source */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type SupportedLanguage } from '@/i18n/languages';
import { type applyStoredLanguage as ApplyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import { type GlanceableApproveResult } from '@/lib/glanceable/approve-ask';
import { getGlanceableSinks } from '@/lib/glanceable/sink-registry';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';

import {
  APPROVE_AGENT_TASK_KEY,
  APPROVE_WORKER_TASK_KEY,
  type ApproveRunner,
  handleApproveTask,
  registerApproveTask,
  runApproveTask,
} from './approve-task';

const AGGREGATE_INPUT = {
  action: 'com.kilocode.activeagentsliveupdate.action.APPROVE',
  session_id: 'ses_1',
  permission_id: 'perm_1',
};

const ASK: WaitingAsk = {
  kiloSessionId: 'ses_1',
  status: 'permission',
  isCloudAgent: true,
  scopeKey: 'scope-key',
  organizationId: 'org_1',
  userId: 'u1',
  recordedAt: 1_750_000_000_000,
  statusUpdatedAt: null,
  boundPermissionId: 'perm_1',
};

const mocks = vi.hoisted(() => {
  const order: string[] = [];
  return {
    readWaitingAsk: vi.fn<() => Promise<WaitingAsk | null>>(),
    recordWaitingAsk: vi.fn<(ask: WaitingAsk | null) => void>(),
    restorePersistedGlanceable: vi.fn<() => Promise<void>>(),
    runGlanceableApprove: vi.fn<() => Promise<GlanceableApproveResult>>(),
    refreshGlanceableSnapshot: vi.fn<() => Promise<void>>(),
    setGlanceableActionNotice: vi.fn<(notice: string | null) => void>(),
    setGlanceableActionApproving: vi.fn<(approving: boolean) => void>(),
    approving: false,
    renderedApproving: [] as boolean[],
    renderStoredSnapshotWithNotice:
      vi.fn<(ctx: { userId: string; organizationId: string | null }) => void | Promise<void>>(),
    // The raise's app-owned needs-input notification, retired by an ended ask.
    // Mocked because the real module loads expo-notifications, which this pure
    // suite cannot.
    dismissNeedsInputNotification: vi.fn(async (sessionId: string) => {
      await Promise.resolve();
      order.push(`dismiss:${sessionId}`);
    }),
    language: {
      whenLanguagePreferenceLoaded: vi.fn<() => Promise<void>>(),
      getResolvedLanguage: vi.fn<() => SupportedLanguage>(),
    },
    sink: {
      publish: vi.fn(),
      endImmediate: vi.fn(),
      startOrUpdate: vi.fn(),
    },
    order,
    applyStoredLanguage: vi.fn<() => Promise<void>>(),
    approveFrontAgent: vi.fn(async () => {
      await Promise.resolve();
      order.push('approve');
    }),
    registerHeadlessTask: vi.fn(),
    readAppUnlockPreference: vi.fn<() => Promise<'enabled' | 'disabled' | 'unreadable'>>(),
  };
});

vi.mock('@/lib/auth/app-unlock-preference', () => ({
  readAppUnlockPreference: mocks.readAppUnlockPreference,
}));

vi.mock('@/lib/glanceable/waiting-ask', () => ({
  readWaitingAsk: mocks.readWaitingAsk,
  recordWaitingAsk: mocks.recordWaitingAsk,
}));

// The task restores the persisted glanceable before it reads the mirrored ask
// (that store holds the scope key the ask is fenced against); the real module
// needs the native SecureStore.
vi.mock('@/lib/glanceable/persist', () => ({
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));

vi.mock('@/lib/glanceable/approve-ask', () => ({
  runGlanceableApprove: mocks.runGlanceableApprove,
  refreshGlanceableSnapshot: mocks.refreshGlanceableSnapshot,
}));

// The headless task resolves the stored language itself; the real store needs
// the native SecureStore module, which this test does not load.
vi.mock('@/lib/hooks/use-language-preference', () => ({
  whenLanguagePreferenceLoaded: mocks.language.whenLanguagePreferenceLoaded,
  getResolvedLanguage: mocks.language.getResolvedLanguage,
}));

vi.mock('./android-sink', () => ({
  androidSink: mocks.sink,
  setGlanceableActionNotice: mocks.setGlanceableActionNotice,
  setGlanceableActionApproving: mocks.setGlanceableActionApproving,
  renderStoredSnapshotWithNotice: mocks.renderStoredSnapshotWithNotice,
}));

vi.mock('@/lib/needs-input-notification', () => ({
  dismissNeedsInputNotification: mocks.dismissNeedsInputNotification,
}));

// The task must run with no Activity and no rendered tree: AppRegistry is the
// only React Native surface reachable here, so a renderer dependency would fail
// this suite.
vi.mock('react-native', () => ({
  AppRegistry: { registerHeadlessTask: mocks.registerHeadlessTask },
}));

vi.mock('@/lib/glanceable/apply-stored-language', async importOriginal => {
  const actual = await importOriginal<{ applyStoredLanguage: typeof ApplyStoredLanguage }>();
  mocks.applyStoredLanguage.mockImplementation(async () => {
    await actual.applyStoredLanguage();
    mocks.order.push('language');
  });
  return { applyStoredLanguage: mocks.applyStoredLanguage };
});
vi.mock('@/lib/glanceable/approve-front-agent', () => ({
  approveFrontAgent: mocks.approveFrontAgent,
}));

const NATIVE_SOURCE_DIR = join(
  __dirname,
  '..',
  '..',
  'modules',
  'active-agents-live-update',
  'android',
  'src',
  'main',
  'java',
  'com',
  'kilocode',
  'activeagentsliveupdate'
);
const WORKER_SOURCE = readFileSync(join(NATIVE_SOURCE_DIR, 'ActiveAgentsApproveWorker.kt'), 'utf8');
const SERVICE_SOURCE = readFileSync(
  join(NATIVE_SOURCE_DIR, 'ActiveAgentsApproveTaskService.kt'),
  'utf8'
);
const APP_ENTRY_SOURCE = readFileSync(join(__dirname, '..', '..', 'index.js'), 'utf8');
const APPROVE_TASK_SOURCE = readFileSync(join(__dirname, 'approve-task.ts'), 'utf8');

describe('the headless approve language step', () => {
  it('applies the stored language directly without loading the widget register module', () => {
    expect(APPROVE_TASK_SOURCE).toMatch(
      /async function applyLanguageBestEffort[\s\S]*?await applyStoredLanguage\(\)/
    );
    expect(APPROVE_TASK_SOURCE).not.toContain("import('./register')");
  });
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.approving = false;
  mocks.renderedApproving = [];
  mocks.setGlanceableActionApproving.mockImplementation(approving => {
    mocks.approving = approving;
  });
  mocks.renderStoredSnapshotWithNotice.mockImplementation(async () => {
    mocks.renderedApproving.push(mocks.approving);
    await Promise.resolve();
  });
  mocks.language.whenLanguagePreferenceLoaded.mockResolvedValue(undefined);
  mocks.language.getResolvedLanguage.mockReturnValue('en');
  mocks.readWaitingAsk.mockResolvedValue(ASK);
  mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
  mocks.refreshGlanceableSnapshot.mockResolvedValue(undefined);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
  mocks.readAppUnlockPreference.mockResolvedValue('disabled');
  // The language case switches the shared instance; every other case is English.
  await i18n.changeLanguage('en');
});

describe('handleApproveTask', () => {
  it('redraws a legacy aggregate Approve without approving or clearing the ask', async () => {
    await handleApproveTask(AGGREGATE_INPUT);

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionNotice).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
    expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
    expect(mocks.readWaitingAsk).toHaveBeenCalledTimes(1);
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledExactlyOnceWith({
      userId: 'u1',
      organizationId: 'org_1',
      answeredKiloSessionId: 'ses_1',
      askEnded: false,
    });
  });

  it('redraws only after applying the stored language', async () => {
    await handleApproveTask(AGGREGATE_INPUT);

    const languageOrder = mocks.language.whenLanguagePreferenceLoaded.mock.invocationCallOrder[0];
    const refreshOrder = mocks.refreshGlanceableSnapshot.mock.invocationCallOrder[0];
    expect(languageOrder).toBeLessThan(refreshOrder ?? Number.POSITIVE_INFINITY);
  });

  it('does nothing when no ask is recorded', async () => {
    mocks.readWaitingAsk.mockResolvedValue(null);

    await expect(handleApproveTask(AGGREGATE_INPUT)).resolves.toBeUndefined();

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('resolves without republishing when the record read itself throws', async () => {
    mocks.readWaitingAsk.mockRejectedValue(new Error('store unavailable'));

    await expect(handleApproveTask(AGGREGATE_INPUT)).resolves.toBeUndefined();

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('resolves when the republish itself fails', async () => {
    mocks.refreshGlanceableSnapshot.mockRejectedValue(new Error('offline'));

    await expect(handleApproveTask(AGGREGATE_INPUT)).resolves.toBeUndefined();
  });

  it.each([
    ['no input', undefined],
    ['missing permission', { action: AGGREGATE_INPUT.action, session_id: 'ses_1' }],
    ['missing session', { action: AGGREGATE_INPUT.action, permission_id: 'perm_1' }],
    [
      'empty permission',
      { action: AGGREGATE_INPUT.action, session_id: 'ses_1', permission_id: '' },
    ],
  ])(
    'refuses an unbound aggregate Approve (%s) without touching the ask',
    async (_label, input) => {
      await expect(handleApproveTask(input)).resolves.toBeUndefined();

      expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
      expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
      expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
      expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    }
  );

  it('registers the Android sink so the republish reaches the notification', () => {
    expect(getGlanceableSinks()).toContain(mocks.sink);
  });

  it('refuses to approve when Biometric App Lock is enabled', async () => {
    mocks.readAppUnlockPreference.mockResolvedValueOnce('enabled');

    await expect(handleApproveTask()).resolves.toBeUndefined();

    expect(mocks.readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionNotice).not.toHaveBeenCalled();
  });

  it('fails closed without approving when the App Lock preference is unreadable', async () => {
    mocks.readAppUnlockPreference.mockResolvedValueOnce('unreadable');

    await expect(handleApproveTask()).resolves.toBeUndefined();

    expect(mocks.readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.dismissNeedsInputNotification).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionNotice).not.toHaveBeenCalled();
  });
});

/** The injected approval: resolved or rejected, never reaching the outcome. */
const approveThatResolves = (): ApproveRunner => vi.fn().mockResolvedValue(undefined);

describe('runApproveTask', () => {
  it('applies the stored language before it approves', async () => {
    const approve = vi.fn(async () => {
      await Promise.resolve();
      mocks.order.push('approve');
    });

    await runApproveTask(approve);

    expect(mocks.order).toEqual(['language', 'approve']);
  });

  it('finishes the task when the approval fails', async () => {
    const approve = vi.fn().mockRejectedValue(new Error('permission response rejected'));

    await expect(runApproveTask(approve)).resolves.toBeUndefined();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('still approves when the language cannot be applied', async () => {
    mocks.applyStoredLanguage.mockRejectedValueOnce(new Error('SecureStore unavailable'));
    const approve = approveThatResolves();

    await expect(runApproveTask(approve)).resolves.toBeUndefined();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('refuses to approve when Biometric App Lock is enabled', async () => {
    mocks.readAppUnlockPreference.mockResolvedValueOnce('enabled');
    const approve = approveThatResolves();

    await expect(runApproveTask(approve)).resolves.toBeUndefined();

    expect(mocks.readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
  });

  it('fails closed without approving when the App Lock preference is unreadable', async () => {
    mocks.readAppUnlockPreference.mockResolvedValueOnce('unreadable');
    const approve = approveThatResolves();

    await expect(runApproveTask(approve)).resolves.toBeUndefined();

    expect(mocks.readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
  });

  it('approves when Biometric App Lock is disabled', async () => {
    mocks.readAppUnlockPreference.mockResolvedValueOnce('disabled');
    const approve = approveThatResolves();

    await expect(runApproveTask(approve)).resolves.toBeUndefined();

    expect(approve).toHaveBeenCalledTimes(1);
  });
});

/** One member's source, so a lifecycle claim is asserted where it lives. */
function workerMember(header: string): string {
  const escaped = header.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(`${escaped}[\\s\\S]*?\\n  \\}`).exec(WORKER_SOURCE)?.[0] ?? '';
}

describe('the headless task key contract', () => {
  it('matches the Kotlin task-service key', () => {
    const kotlinKey = /const val TASK_KEY = "([^"]+)"/.exec(SERVICE_SOURCE)?.[1];

    expect(kotlinKey).toBe(APPROVE_AGENT_TASK_KEY);
  });

  it('matches the Kotlin worker task name', () => {
    const kotlinKey = /const val TASK_NAME = "([^"]+)"/.exec(WORKER_SOURCE)?.[1];

    expect(kotlinKey).toBe(APPROVE_WORKER_TASK_KEY);
  });

  it('registers the service task under the exported service key', () => {
    registerApproveTask();

    expect(mocks.registerHeadlessTask).toHaveBeenCalledWith(
      APPROVE_AGENT_TASK_KEY,
      expect.any(Function)
    );
  });

  it('consumes the exported worker key in the app entry without repeating the literal', () => {
    expect(APP_ENTRY_SOURCE).toContain('APPROVE_WORKER_TASK_KEY');
    expect(APP_ENTRY_SOURCE).toContain('APPROVE_WORKER_TASK_KEY,');
    expect(APP_ENTRY_SOURCE).not.toContain(APPROVE_WORKER_TASK_KEY);
  });
});

describe('the headless worker lifecycle', () => {
  it('resolves the worker and detaches its listener when it is stopped', () => {
    const onStopped = workerMember('override fun onStopped()');

    // WorkManager must not be left with a future that never completes: a stop
    // can land before the ReactContext initializes, or before the task finishes.
    expect(onStopped).toContain('completer?.set(Result.failure())');
    // The ReactHost is shared and outlives the worker, so the stop path has to
    // remove the pending listener it added.
    expect(onStopped).toContain('detachReactInstanceListener()');
    expect(WORKER_SOURCE).toContain('host.removeReactInstanceEventListener(listener)');
  });

  it('holds the listener it attaches so a stop can detach it', () => {
    const startTask = workerMember('private fun startTask(reactHost: ReactHost)');

    expect(startTask).toContain('pendingReactHost = reactHost');
    expect(startTask).toContain('pendingListener = listener');
    expect(startTask).toContain('reactHost.addReactInstanceEventListener(listener)');
  });

  it('matches a task finish only against an id this worker started', () => {
    // `HeadlessJsTaskContext` numbers from 1, so 0 was never a real id and could
    // not tell "no task started" apart from a finish event.
    expect(WORKER_SOURCE).toContain('private const val NO_TASK_ID = -1');
    expect(WORKER_SOURCE).toContain('private var taskId = NO_TASK_ID');
    expect(WORKER_SOURCE).toContain('this.taskId != NO_TASK_ID && this.taskId == taskId');
  });

  it('re-checks the stop on the UI thread before it starts headless JS', () => {
    const invokeStartTask = workerMember('private fun invokeStartTask(reactContext: ReactContext)');
    const hop = invokeStartTask.slice(invokeStartTask.indexOf('UiThreadUtil.runOnUiThread'));
    const stopCheck = hop.indexOf('if (stopped || completer == null)');
    const start = hop.indexOf('taskContext.startTask');

    // The guard before the hop runs on the worker's thread while WorkManager
    // stops the worker on the main thread: a stop can land between the two, so
    // the runnable has to repeat the check before it starts the task.
    expect(stopCheck).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(stopCheck);
  });

  it('registers the task listener behind the stop re-check, not on the worker thread', () => {
    const invokeStartTask = workerMember('private fun invokeStartTask(reactContext: ReactContext)');
    const beforeHop = invokeStartTask.slice(
      0,
      invokeStartTask.indexOf('UiThreadUtil.runOnUiThread')
    );
    const hop = invokeStartTask.slice(invokeStartTask.indexOf('UiThreadUtil.runOnUiThread'));
    const stopCheck = hop.indexOf('if (stopped || completer == null)');
    const register = hop.indexOf('taskContext.addTaskEventListener');
    const start = hop.indexOf('taskContext.startTask');

    // WorkManager delivers the stop on this runnable's thread, so registering
    // here, after the re-check, is atomic with the stop: either the stop won and
    // nothing was registered, or the registration stands and onStopped's
    // cleanUpTask removes it. Registered on the worker's thread instead, a stop
    // landing between the checks left the listener attached to the shared
    // HeadlessJsTaskContext, because cleanUpTask removed nothing and the re-check
    // returned without starting a task. It has to come before startTask: a finish
    // only reaches the listeners registered when it lands.
    expect(beforeHop).not.toContain('addTaskEventListener');
    expect(register).toBeGreaterThan(stopCheck);
    expect(start).toBeGreaterThan(register);
  });

  it('arms the ReactContext timeout before it registers the listener', () => {
    const startTask = workerMember('private fun startTask(reactHost: ReactHost)');
    const arm = startTask.indexOf('postDelayed(reactHostTimeout');
    const register = startTask.indexOf('reactHost.addReactInstanceEventListener(listener)');

    // Registration and the timer are set up on the main thread, and the timer
    // comes first: a shared host that never delivers onReactContextInitialized
    // must not leave the worker pending, or `ExistingWorkPolicy.KEEP` would drop
    // every later Approve tap.
    expect(arm).toBeGreaterThanOrEqual(0);
    expect(register).toBeGreaterThan(arm);
    expect(WORKER_SOURCE).toContain('const val REACT_HOST_TIMEOUT_MS');
  });

  it('fails the worker and detaches the listener when the ReactContext never arrives', () => {
    const onTimeout = workerMember('private fun onReactHostTimeout()');

    // Detaching drops a dead work order's callback from the shared host; failing
    // the future resolves the worker, which releases UNIQUE_WORK_NAME so a later
    // Approve tap can enqueue new work.
    expect(onTimeout).toContain('detachReactInstanceListener()');
    expect(onTimeout).toContain('completer?.set(Result.failure())');
    expect(onTimeout).toContain('completer = null');
  });

  it('cancels the ReactContext timeout when the listener is detached', () => {
    const detach = workerMember('private fun detachReactInstanceListener()');

    // The listener callback and a stop both detach, so a task that did start is
    // never failed later by a stale timer.
    expect(detach).toContain('mainHandler.removeCallbacks(reactHostTimeout)');
  });
});
