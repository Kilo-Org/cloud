/* eslint-disable max-lines -- one cohesive suite: the fake dispatcher, the parked-request gates and the refusal paths share the same harness */
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { setAppLockStatus } from '@/lib/app-lock-state';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { beginAuthenticatedOwner } from '@/lib/context-scope';

import type * as AppActionDispatchModule from '@/lib/app-actions/app-action-dispatch';
import {
  type AppActionRequest,
  type AppActionResult,
  type NeedsInputSession,
} from '@/lib/app-actions/app-action-contract';
import {
  getPendingAppAction,
  setPendingAppAction,
  takePendingAppAction,
} from '@/lib/app-actions/pending-app-action';
import { usePendingAppAction } from '@/lib/app-actions/use-pending-app-action';
import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { type SessionAttentionHydration } from '@/lib/session-attention';

type DispatchAppAction = typeof AppActionDispatchModule.dispatchAppActionRequest;

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  dispatch: vi.fn(),
  realDispatch: null as null | DispatchAppAction,
  confirmStart: vi.fn(),
  resolveRepository: vi.fn(),
  startAgent: vi.fn(),
  announcingError: vi.fn(),
  toastError: vi.fn(),
  billingAction: undefined as { label: string; onPress: () => void } | undefined,
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ navigate: mocks.navigate }) }));

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));

// The adapter reaches `react-native` for its accessibility announcement. The
// double forwards the options the way the real adapter does, so a bare copy and
// a toast carrying a step stay distinguishable.
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    error: (msg: string, options?: unknown) => {
      if (options === undefined) {
        mocks.announcingError(msg);
        return mocks.toastError(msg);
      }
      mocks.announcingError(msg, options);
      return mocks.toastError(msg, options);
    },
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

// The role the hook reads for the step a refusal offers lives behind the
// organization query chain, which this harness does not mount.
vi.mock('@/lib/trial-refusal', () => ({
  useBillingAction: () => mocks.billingAction,
  useCanManageBilling: () => mocks.billingAction !== undefined,
  useTrialRefusalAction: (isRefusal: boolean) => (isRefusal ? mocks.billingAction : undefined),
}));

// This harness keeps the dispatcher active and replaces its UI and create boundaries.
vi.mock('@/lib/app-actions/confirm-app-action-start', () => ({
  confirmAppActionStart: mocks.confirmStart,
}));

vi.mock('@/lib/app-actions/start-agent', () => ({
  resolveStartAgentRepository: mocks.resolveRepository,
  startAgent: mocks.startAgent,
}));

// The refusal decision stays real — it is the contract's, and the hook must
// consume the real one. Only the dispatch is replaced, by a function that can
// run the real one with its default dependencies; the StartAgent branch would
// otherwise load the headless create's module graph.
vi.mock('@/lib/app-actions/app-action-dispatch', async importOriginal => {
  const actual = await importOriginal<typeof AppActionDispatchModule>();
  mocks.realDispatch = actual.dispatchAppActionRequest;
  return { ...actual, dispatchAppActionRequest: mocks.dispatch };
});

/** The real dispatcher with the default dependencies the mocks install. */
function dispatchWithDefaults(request: AppActionRequest): Promise<AppActionResult> {
  const dispatch = mocks.realDispatch;
  if (dispatch === null) {
    throw new Error('the real dispatcher was not loaded');
  }
  return dispatch(request);
}

type HarnessProps = {
  attentionHydration: SessionAttentionHydration;
  isError: boolean;
  isLoading: boolean;
  needsInputRows: NeedsInputSession[];
  orgLoaded: boolean;
};

const SETTLED: HarnessProps = {
  attentionHydration: 'ready',
  isError: false,
  isLoading: false,
  needsInputRows: [],
  orgLoaded: true,
};

function Harness(props: HarnessProps): null {
  usePendingAppAction(props);
  return null;
}

type LockHarnessProps = HarnessProps & { lockStatus: AppLockStatus };

function LockHarness({ lockStatus, ...props }: LockHarnessProps): ReactElement {
  return createElement(
    AppUnlockStatusContext.Provider,
    { value: lockStatus },
    createElement(Harness, props)
  );
}

function mountWithLock(
  props: HarnessProps,
  lockStatus: AppLockStatus
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(LockHarness, { ...props, lockStatus }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function updateLock(
  renderer: TestRenderer.ReactTestRenderer,
  props: HarnessProps,
  lockStatus: AppLockStatus
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(createElement(LockHarness, { ...props, lockStatus }));
  });
}

function mount(props: HarnessProps): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(Harness, props));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function update(
  renderer: TestRenderer.ReactTestRenderer,
  props: HarnessProps
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(createElement(Harness, props));
  });
}

describe('usePendingAppAction', () => {
  beforeEach(() => {
    // React 19 requires the act environment flag before `act` supports
    // effects (same setup as use-pending-deep-link-restore.mounted.test.tsx).
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    setAppLockStatus('unlocked');
    mocks.confirmStart.mockResolvedValue(true);
    mocks.resolveRepository.mockImplementation(({ repository }: { repository?: string }) =>
      Promise.resolve({
        ok: true,
        repository: {
          platform: 'github',
          fullName: repository ?? 'owner/recent',
          isPrivate: false,
        },
      })
    );
    mocks.billingAction = undefined;
    takePendingAppAction();
  });

  afterEach(() => {
    takePendingAppAction();
  });

  it('navigates to the destination of an open action the contract resolves', () => {
    setPendingAppAction({
      action: 'OpenPullRequest',
      pullRequest: 'https://github.com/o/r/pull/7',
    });
    const renderer = mount(SETTLED);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/(app)/pr-review/o/r/7');
    expect(mocks.announcingError).not.toHaveBeenCalled();
    expect(getPendingAppAction()).toBeNull();
    renderer.unmount();
  });

  it('reports the refusal for an open action that names no destination and opens nothing', async () => {
    setPendingAppAction({ action: 'OpenPullRequest', pullRequest: 'https://example.com/x' });
    const renderer = mount(SETTLED);
    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('prReview.linkPasteNotAPullRequest')
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(getPendingAppAction()).toBeNull();
    // A later re-render cannot re-fire the consumed refusal.
    await update(renderer, SETTLED);
    expect(mocks.announcingError).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('runs a parked StartAgent and shows the failure the dispatch reports', async () => {
    mocks.dispatch.mockResolvedValue({
      ok: false,
      action: 'StartAgent',
      retryable: true,
      code: 'start-failed',
      message: i18n.t('agentChat.session.serviceUnavailable'),
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({
      action: 'StartAgent',
      prompt: 'fix the build',
    });
    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('agentChat.session.serviceUnavailable')
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('offers the plan step with a trial refusal', async () => {
    const openBilling = vi.fn<() => void>();
    mocks.billingAction = { label: 'Manage billing', onPress: openBilling };
    mocks.dispatch.mockResolvedValue({
      ok: false,
      action: 'StartAgent',
      retryable: false,
      code: 'start-failed',
      message: i18n.t('common.organizationTrialEndedBilling'),
      trialRefusal: true,
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);

    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('common.organizationTrialEndedBilling'),
      { action: { label: 'Manage billing', onClick: expect.any(Function) } }
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it("announces the step's reader copy when the OS path mapped the member sentence", async () => {
    const openBilling = vi.fn<() => void>();
    mocks.billingAction = { label: 'Manage billing', onPress: openBilling };
    // What the OS path reports: it carries no organization, so the create's
    // refusal arrives member-worded and the hook must re-derive it.
    mocks.dispatch.mockResolvedValue({
      ok: false,
      action: 'StartAgent',
      retryable: false,
      code: 'start-failed',
      message: i18n.t('common.organizationTrialEnded'),
      trialRefusal: true,
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);

    expect(i18n.t('common.organizationTrialEndedBilling')).not.toBe(
      i18n.t('common.organizationTrialEnded')
    );
    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('common.organizationTrialEndedBilling'),
      { action: { label: 'Manage billing', onClick: expect.any(Function) } }
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('announces a failure that is not a trial refusal verbatim with no step', async () => {
    mocks.billingAction = { label: 'Manage billing', onPress: vi.fn<() => void>() };
    mocks.dispatch.mockResolvedValue({
      ok: false,
      action: 'StartAgent',
      retryable: true,
      code: 'start-failed',
      message: i18n.t('agentChat.session.serviceUnavailable'),
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);

    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('agentChat.session.serviceUnavailable')
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('holds a parked StartAgent until the confirmation is answered', async () => {
    const answer = Promise.withResolvers<boolean>();
    mocks.confirmStart.mockReturnValue(answer.promise);
    mocks.startAgent.mockResolvedValue({
      ok: true,
      action: 'StartAgent',
      sessionId: 'ses_11',
      message: '',
    });
    mocks.dispatch.mockImplementation(dispatchWithDefaults);
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);
    expect(mocks.confirmStart).toHaveBeenCalledExactlyOnceWith({
      prompt: 'fix the build',
      repository: 'GitHub: owner/recent',
    });
    await update(renderer, SETTLED);
    expect(mocks.startAgent).not.toHaveBeenCalled();
    await act(async () => {
      answer.resolve(true);
      await Promise.resolve();
    });
    expect(mocks.startAgent).toHaveBeenCalledExactlyOnceWith({
      prompt: 'fix the build',
      resolvedRepository: { platform: 'github', fullName: 'owner/recent', isPrivate: false },
    });
    renderer.unmount();
  });

  it('creates nothing when the parked StartAgent confirmation is declined', async () => {
    mocks.confirmStart.mockResolvedValue(false);
    mocks.dispatch.mockImplementation(dispatchWithDefaults);
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build', repository: 'o/r' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({
      action: 'StartAgent',
      prompt: 'fix the build',
      repository: 'o/r',
    });
    expect(mocks.startAgent).not.toHaveBeenCalled();
    expect(mocks.announcingError).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('opens the session a completed StartAgent parked', async () => {
    mocks.dispatch.mockImplementation(() => {
      // What the real dispatcher does with a successful create: park the
      // session it produced for the consumer.
      setPendingAppAction({ action: 'OpenSession', sessionId: 'ses_7' });
      return {
        ok: true,
        action: 'StartAgent',
        sessionId: 'ses_7',
        href: '/(app)/agent-chat/ses_7',
        message: '',
      };
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mount(SETTLED);
    await update(renderer, SETTLED);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/(app)/agent-chat/ses_7');
    renderer.unmount();
  });

  it.each([
    { lockStatus: 'locked' as const, name: 'locked' },
    { lockStatus: 'preference-loading' as const, name: 'still reading preferences' },
  ])('holds a parked StartAgent while $name and runs it once unlocked', async ({ lockStatus }) => {
    mocks.dispatch.mockResolvedValue({
      ok: true,
      action: 'StartAgent',
      sessionId: 'ses_11',
      message: '',
    });
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mountWithLock(SETTLED, lockStatus);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.announcingError).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(getPendingAppAction()).toEqual({ action: 'StartAgent', prompt: 'fix the build' });

    await updateLock(renderer, SETTLED, 'unlocked');
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({
      action: 'StartAgent',
      prompt: 'fix the build',
    });
    expect(getPendingAppAction()).toBeNull();
    renderer.unmount();
  });

  it('holds an open action and its refusal while locked', async () => {
    setPendingAppAction({
      action: 'OpenPullRequest',
      pullRequest: 'https://github.com/o/r/pull/7',
    });
    const renderer = mountWithLock(SETTLED, 'locked');
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.announcingError).not.toHaveBeenCalled();
    expect(getPendingAppAction()).not.toBeNull();

    await updateLock(renderer, SETTLED, 'unlocked');
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/(app)/pr-review/o/r/7');
    renderer.unmount();

    setPendingAppAction({ action: 'OpenPullRequest', pullRequest: 'https://example.com/x' });
    const refusalRenderer = mountWithLock(SETTLED, 'locked');
    expect(mocks.announcingError).not.toHaveBeenCalled();
    expect(getPendingAppAction()).not.toBeNull();

    await updateLock(refusalRenderer, SETTLED, 'unlocked');
    expect(mocks.announcingError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('prReview.linkPasteNotAPullRequest')
    );
    refusalRenderer.unmount();
  });

  it('does not announce a StartAgent failure that settles after an account switch', async () => {
    const result = Promise.withResolvers<AppActionResult>();
    mocks.dispatch.mockReturnValue(result.promise);
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mountWithLock(SETTLED, 'unlocked');
    expect(mocks.dispatch).toHaveBeenCalledOnce();

    setSignOutActive(false);
    bumpAuthEpoch();
    beginAuthenticatedOwner();
    await act(async () => {
      result.resolve({
        ok: false,
        action: 'StartAgent',
        retryable: true,
        code: 'start-failed',
        message: i18n.t('agentChat.session.serviceUnavailable'),
      });
      await Promise.resolve();
    });
    expect(mocks.announcingError).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('does not announce a StartAgent failure that settles after the app re-locks', async () => {
    const result = Promise.withResolvers<AppActionResult>();
    mocks.dispatch.mockReturnValue(result.promise);
    setPendingAppAction({ action: 'StartAgent', prompt: 'fix the build' });
    const renderer = mountWithLock(SETTLED, 'unlocked');
    expect(mocks.dispatch).toHaveBeenCalledOnce();

    await updateLock(renderer, SETTLED, 'locked');
    await act(async () => {
      result.resolve({
        ok: false,
        action: 'StartAgent',
        retryable: true,
        code: 'start-failed',
        message: i18n.t('agentChat.session.serviceUnavailable'),
      });
      await Promise.resolve();
    });
    expect(mocks.announcingError).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each([
    { hold: { isLoading: true }, name: 'the live list has settled' },
    { hold: { attentionHydration: 'loading' as const }, name: 'the ack store has hydrated' },
  ])('holds OpenNeedsInput until $name', async ({ hold }) => {
    // The second case pins the hold to the store's phase alone: behind an
    // unhydrated store the request would open a session already answered.
    const rows: NeedsInputSession[] = [
      { id: 'ses_wait', status: 'question', hydration: 'ready', isAcked: false },
    ];
    setPendingAppAction({ action: 'OpenNeedsInput' });
    const renderer = mount({ ...SETTLED, ...hold, needsInputRows: rows });
    // Not settled: the request stays parked, nothing acts.
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(getPendingAppAction()).toEqual({ action: 'OpenNeedsInput' });
    // Settled: the single waiting session is the destination.
    await update(renderer, { ...SETTLED, needsInputRows: rows });
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/(app)/agent-chat/ses_wait');
    renderer.unmount();
  });
});
