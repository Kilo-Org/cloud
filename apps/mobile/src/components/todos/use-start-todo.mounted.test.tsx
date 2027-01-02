/* eslint-disable max-lines -- one suite owns every admission case for the shared to-do start store */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import { i18n } from '@/i18n';
import { AGENT_SESSION_NAV_GUARD_MS } from '@/components/agents/agent-session-nav-guard';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  beginTodoStart,
  clearTodoStarts,
  getTodoStartsSnapshot,
} from '@/lib/todos/todo-start-store';
import { act } from '@/test/renderer';

import { createHarness, LIST, TODO } from './use-start-todo.mounted.test-helpers';

const state = vi.hoisted(() => ({
  startAgent: vi.fn(),
  link: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  push: vi.fn(),
  toastError: vi.fn(),
  focusEffects: [] as (() => void)[],
  // The memberships the hook resolves the list's role from.
  orgs: [] as { organizationId: string; role?: string }[],
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: state.push }),
  useFocusEffect: (effect: () => void) => {
    state.focusEffects.push(effect);
  },
}));
vi.mock('sonner-native', () => ({ toast: { error: state.toastError } }));
// The toast adapter announces through `react-native`'s AccessibilityInfo,
// which this harness does not build.
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: () => undefined },
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: async () => {
    await Promise.resolve();
  },
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('@/lib/app-actions/start-agent', () => ({ startAgent: state.startAgent }));
vi.mock('@/lib/hooks/todo-session-link', () => ({ linkStartedTodoSession: state.link }));
vi.mock('@/lib/agent-session-cache', () => ({
  invalidateAgentSessionQueries: state.invalidate,
}));
vi.mock('@/components/agents/use-agent-session-navigator', () => ({
  useAgentSessionNavigator: () => state.navigate,
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }));
// The hook resolves the list's role from the shared membership list through
// the organization query chain, which this harness does not mount. The real
// `isMoneyRole` rule is applied to whatever role a case sets.
vi.mock('@/lib/hooks/use-organization-queries', async () => {
  const { canManageOrganizationBilling } = await vi.importActual<typeof OrganizationsModule>(
    '@kilocode/app-shared/organizations'
  );
  return {
    isMoneyRole: canManageOrganizationBilling,
    useOrgBoundary: () => ({ orgs: state.orgs }),
  };
});

const todo = TODO;
const list = LIST;
const harness = createHarness();
const { mounted, start, rerender } = harness;

beforeEach(async () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('en');
  state.focusEffects = [];
  state.startAgent.mockReset();
  state.link.mockReset();
  state.invalidate.mockReset();
  state.navigate.mockReset();
  state.push.mockReset();
  state.toastError.mockReset();
  state.orgs = [];
  state.link.mockResolvedValue(undefined);
  state.invalidate.mockResolvedValue(undefined);
  setSignOutActive(false);
  clearTodoStarts();
  harness.mount();
});

afterEach(() => {
  harness.unmount();
  clearTodoStarts();
  setSignOutActive(false);
  vi.restoreAllMocks();
});

describe('useStartTodo start now', () => {
  it('opens the started session when the link fails', async () => {
    state.startAgent.mockResolvedValue({ ok: true, sessionId: 'session-1', message: '' });
    state.link.mockRejectedValue(new Error('link failed'));

    await start();

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-1', 'organization-1');
    expect(state.link).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refreshSessions: false, sessionId: 'session-1' })
    );
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('todos.item.startRefreshFailed')
    );
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('refreshes agent sessions once even when the title is blank', async () => {
    state.startAgent.mockResolvedValue({ ok: true, sessionId: 'session-blank', message: '' });
    const linkSettled = Promise.withResolvers<undefined>();
    state.link.mockReturnValue(linkSettled.promise);

    await act(async () => {
      void mounted().startNow({ id: todo.id, title: '   ', notes: null }, list);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.link).toHaveBeenCalledOnce();
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(mounted().isStarting(todo.id)).toBe(true);

    await act(async () => {
      linkSettled.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('skips the start refresh at the account boundary', async () => {
    const pending = Promise.withResolvers<unknown>();
    state.startAgent.mockReturnValueOnce(pending.promise);
    let firstStart: Promise<void> | undefined = undefined;
    await act(async () => {
      firstStart = mounted().startNow(todo, list);
      await Promise.resolve();
    });

    act(() => {
      clearTodoStarts();
      beginTodoStart(todo.id);
    });
    await act(async () => {
      pending.resolve({ ok: true, sessionId: 'session-stale', message: '' });
      await firstStart;
    });

    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.link).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it('opens the started session when the cache refresh fails', async () => {
    state.startAgent.mockResolvedValue({ ok: true, sessionId: 'session-2', message: '' });
    state.invalidate.mockRejectedValue(new Error('refresh failed'));

    await start();

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-2', 'organization-1');
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('todos.item.startRefreshFailed')
    );
  });

  it('does not navigate or throw when the start itself fails', async () => {
    state.startAgent.mockResolvedValue({ ok: false, message: 'No credits left' });

    await start();

    expect(state.navigate).not.toHaveBeenCalled();
    // The adapter forwards the options argument, so a refusal with no step is
    // still this call reaching the toast.
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith('No credits left', undefined);
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('offers the plan step with the trial refusal to a role that can change the plan', async () => {
    state.orgs = [{ organizationId: 'organization-1', role: 'owner' }];
    rerender();
    state.startAgent.mockResolvedValue({
      ok: false,
      message: i18n.t('common.organizationTrialEndedBilling'),
      trialRefusal: true,
    });

    await start();

    expect(state.startAgent).toHaveBeenCalledWith(
      expect.objectContaining({ canManageBilling: true })
    );
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('common.organizationTrialEndedBilling'),
      { action: { label: i18n.t('organization.hub.manageBilling'), onClick: expect.any(Function) } }
    );
    // The role was read for the list's organization, so the step opens that
    // organization's billing rather than the device's selection.
    const [, options] = state.toastError.mock.calls.at(-1) as [
      string,
      { action: { onClick: () => void } } | undefined,
    ];
    options?.action.onClick();
    expect(state.push).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/billing?org=organization-1'
    );
    expect(state.navigate).not.toHaveBeenCalled();
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('keeps the owner-naming refusal and no step for a role that cannot change the plan', async () => {
    state.orgs = [{ organizationId: 'organization-1', role: 'member' }];
    rerender();
    state.startAgent.mockResolvedValue({
      ok: false,
      message: i18n.t('common.organizationTrialEnded'),
      trialRefusal: true,
    });

    await start();

    expect(state.startAgent).toHaveBeenCalledWith(
      expect.objectContaining({ canManageBilling: false })
    );
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith(
      i18n.t('common.organizationTrialEnded'),
      undefined
    );
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('reports a thrown start instead of rejecting', async () => {
    state.startAgent.mockRejectedValue(new Error('exploded'));

    await start();

    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.toastError).toHaveBeenCalledExactlyOnceWith(i18n.t('common.somethingWentWrong'));
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('leaves no entry behind after a refused start', async () => {
    state.startAgent.mockResolvedValue({ ok: false, message: 'No credits left' });

    await start();

    // The toast owns the refusal copy and the row reads only a pending phase, so
    // a settled failure would sit in the store for the life of this surface.
    expect(getTodoStartsSnapshot().states.size).toBe(0);

    state.startAgent.mockRejectedValue(new Error('exploded'));
    await start();
    expect(getTodoStartsSnapshot().states.size).toBe(0);
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('shares in-flight admission across mounted surfaces', async () => {
    const pending = Promise.withResolvers<unknown>();
    state.startAgent.mockReturnValueOnce(pending.promise);
    const other = createHarness();
    other.mount();
    try {
      let firstStart: Promise<void> | undefined = undefined;
      await act(async () => {
        firstStart = mounted().startNow(todo, list);
        await Promise.resolve();
      });

      expect(other.mounted().isStarting(todo.id)).toBe(true);
      await act(async () => {
        await other.mounted().startNow(todo, list);
      });
      expect(state.startAgent).toHaveBeenCalledOnce();

      await act(async () => {
        pending.resolve({ ok: true, sessionId: 'session-shared', message: '' });
        await firstStart;
      });
      expect(other.mounted().isStarting(todo.id)).toBe(false);
      expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-shared', 'organization-1');
    } finally {
      other.unmount();
    }
  });

  it('keeps in-flight admission across an unmount and remount', async () => {
    const pending = Promise.withResolvers<unknown>();
    state.startAgent.mockReturnValueOnce(pending.promise);
    let firstStart: Promise<void> | undefined = undefined;
    await act(async () => {
      firstStart = mounted().startNow(todo, list);
      await Promise.resolve();
    });
    expect(mounted().isStarting(todo.id)).toBe(true);

    harness.unmount();
    const remounted = createHarness();
    remounted.mount();
    try {
      expect(remounted.mounted().isStarting(todo.id)).toBe(true);
      await act(async () => {
        await remounted.mounted().startNow(todo, list);
      });
      expect(state.startAgent).toHaveBeenCalledOnce();

      await act(async () => {
        pending.resolve({ ok: true, sessionId: 'session-remount', message: '' });
        await firstStart;
      });
      expect(remounted.mounted().isStarting(todo.id)).toBe(false);
      expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-remount', 'organization-1');
    } finally {
      remounted.unmount();
    }
  });

  it('invalidates in-flight admission at the account boundary without releasing a newer start', async () => {
    const pending = Promise.withResolvers<unknown>();
    state.startAgent.mockReturnValueOnce(pending.promise);
    let firstStart: Promise<void> | undefined = undefined;
    await act(async () => {
      firstStart = mounted().startNow(todo, list);
      await Promise.resolve();
    });
    expect(mounted().isStarting(todo.id)).toBe(true);

    const admitted: (NonNullable<ReturnType<typeof beginTodoStart>> | null)[] = [];
    act(() => {
      clearTodoStarts();
      admitted.push(beginTodoStart(todo.id));
    });
    const newer = admitted[0];
    expect(mounted().isStarting(todo.id)).toBe(true);

    await act(async () => {
      pending.resolve({ ok: false, message: 'refused after boundary' });
      await firstStart;
    });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.toastError).not.toHaveBeenCalled();
    expect(newer?.owns()).toBe(true);
    expect(getTodoStartsSnapshot().states.get(todo.id)?.status).toBe('pending');

    act(() => {
      newer?.abandon();
    });
    expect(getTodoStartsSnapshot().states.size).toBe(0);
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('ignores a second start for a to-do that is already starting', async () => {
    const pending = Promise.withResolvers<unknown>();
    state.startAgent.mockReturnValueOnce(pending.promise);

    await act(async () => {
      const first = mounted().startNow(todo, list);
      const second = mounted().startNow(todo, list);
      pending.resolve({ ok: true, sessionId: 'session-3', message: '' });
      await first;
      await second;
    });

    expect(state.startAgent).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-3', 'organization-1');
  });

  it('starting a second to-do leaves the first row’s start visible and refuses a second press on it', async () => {
    const firstStart = Promise.withResolvers<unknown>();
    const secondStart = Promise.withResolvers<unknown>();
    state.startAgent
      .mockReturnValueOnce(firstStart.promise)
      .mockReturnValueOnce(secondStart.promise);
    const other = { id: 'todo-2', title: 'Second task', notes: null };

    await act(async () => {
      void mounted().startNow(todo, list);
      void mounted().startNow(other, list);
      await Promise.resolve();
    });

    // Both rows show their own start while both requests are out.
    expect(mounted().isStarting(todo.id)).toBe(true);
    expect(mounted().isStarting(other.id)).toBe(true);

    await act(async () => {
      secondStart.resolve({ ok: true, sessionId: 'session-b', message: '' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Settling the second start must not hide the first row's spinner.
    expect(mounted().isStarting(todo.id)).toBe(true);
    expect(mounted().isStarting(other.id)).toBe(false);

    await act(async () => {
      // A second press on the to-do that is still starting is refused.
      await mounted().startNow(todo, list);
      firstStart.resolve({ ok: true, sessionId: 'session-a', message: '' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // One start for A and one for B: the second press on A never reached the agent.
    expect(state.startAgent).toHaveBeenCalledTimes(2);
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('navigates to the started session before linking and then refreshes once after it settles', async () => {
    state.startAgent.mockResolvedValue({ ok: true, sessionId: 'session-link', message: '' });
    const linking = Promise.withResolvers<undefined>();
    const refreshing = Promise.withResolvers<undefined>();
    state.link.mockReturnValue(linking.promise);
    state.invalidate.mockReturnValue(refreshing.promise);

    await act(async () => {
      void mounted().startNow(todo, list);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // The session opens immediately while the link is still out, but the
    // refresh waits for the link attempt and the row stays admitted until both
    // have settled.
    expect(state.link).toHaveBeenCalledOnce();
    expect(state.link).toHaveBeenCalledWith(expect.objectContaining({ refreshSessions: false }));
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-link', 'organization-1');
    expect(mounted().isStarting(todo.id)).toBe(true);

    await act(async () => {
      await mounted().startNow(todo, list);
    });
    expect(state.startAgent).toHaveBeenCalledOnce();

    await act(async () => {
      linking.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(mounted().isStarting(todo.id)).toBe(true);

    await act(async () => {
      refreshing.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('session-link', 'organization-1');
    expect(state.toastError).not.toHaveBeenCalled();
    expect(mounted().isStarting(todo.id)).toBe(false);
  });

  it('opens the review route when the list has no repository', async () => {
    await start({ ...list, gitUrl: null });

    expect(state.startAgent).not.toHaveBeenCalled();
    expect(state.push).toHaveBeenCalledTimes(1);
  });
  it('opens review once on rapid presses and again after the guard window', () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);

    act(() => {
      mounted().review(todo, list);
      mounted().review(todo, list);
    });

    expect(state.push).toHaveBeenCalledTimes(1);
    expect(state.push.mock.calls[0]?.[0]).toContain('/(app)/agent-chat/new?organizationId=');

    nowSpy.mockReturnValue(now + AGENT_SESSION_NAV_GUARD_MS);
    act(() => {
      mounted().review(todo, list);
    });

    expect(state.push).toHaveBeenCalledTimes(2);
  });

  it('opens review again when its screen regains focus', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now());

    act(() => {
      mounted().review(todo, list);
      mounted().review(todo, list);
    });
    expect(state.push).toHaveBeenCalledTimes(1);

    act(() => {
      for (const effect of state.focusEffects) {
        effect();
      }
      mounted().review(todo, list);
    });

    expect(state.push).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });
});
