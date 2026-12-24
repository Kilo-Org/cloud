/* eslint-disable max-lines -- test-renderer is the DOM-free renderer used to mount React/RN trees under vitest (same pattern as the other mounted suites) */
/**
 * Regression test for KILO-APP-6VA: "Attempted to navigate before mounting
 * the Root Layout component" from `SharePayloadNavigator`.
 *
 * The navigator gated delivery on `useRootNavigationReady()`, a React state
 * boolean. When the container detaches in the same commit where the root
 * state updates, that boolean still reads true for the current commit (its
 * effect only schedules `setReady(false)` for the next render), so the
 * navigator consumed the pending share and called `router.setParams` /
 * `router.push` against a container that was no longer ready.
 *
 * The fix re-reads the container's own `isReady()` inside the effect, before
 * taking the pending navigation. This suite mounts the real navigator and
 * the real `useRootNavigationReady` against a controllable container ref:
 * the ref flips to not-ready while the hook's state still reads true, which
 * is exactly the stale window from the crash. The stale case fails against
 * the unpatched navigator, which takes the pending share in that commit.
 */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SharePayloadNavigator } from './share-payload-navigator';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

type Pending = { href: string; shareId: string | null };

const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    ready: true,
    pathname: '/home',
    rootState: { routes: [{ name: 'home' }] } as unknown,
    pending: [] as Pending[],
    takeCalls: 0,
    push: vi.fn<(href: string) => void>(),
    setParams: vi.fn<(params: Record<string, unknown>) => void>(),
  };
  const containerRef = {
    isReady: () => state.ready,
    addListener: (event: string, listener: () => void) => {
      if (event === 'state') {
        listeners.add(listener);
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    ...state,
    get ready() {
      return state.ready;
    },
    set ready(value: boolean) {
      state.ready = value;
    },
    get pathname() {
      return state.pathname;
    },
    set pathname(value: string) {
      state.pathname = value;
    },
    get rootState() {
      return state.rootState;
    },
    set rootState(value: unknown) {
      state.rootState = value;
    },
    get pending() {
      return state.pending;
    },
    get takeCalls() {
      return state.takeCalls;
    },
    set takeCalls(value: number) {
      state.takeCalls = value;
    },
    containerRef,
    emitState: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: nav.push, setParams: nav.setParams }),
  usePathname: () => nav.pathname,
  useRootNavigationState: () => nav.rootState,
  useNavigationContainerRef: () => nav.containerRef,
}));

// The queue under test is the navigator's take/deliver decision, not
// share-navigation's persistence, so the mock keeps only the queue and the
// pure helpers the navigator calls, with their real semantics for these hrefs.
vi.mock('@/lib/share-navigation', () => {
  // Same walk as the real module, over the untyped navigation state tree.
  const containsGate = (state: unknown): boolean => {
    if (!state || typeof state !== 'object') {
      return false;
    }
    const record = state as { name?: unknown; routes?: unknown; state?: unknown };
    if (record.name === 'share-gate') {
      return true;
    }
    if (Array.isArray(record.routes)) {
      return record.routes.some(route => containsGate(route));
    }
    return record.state ? containsGate(record.state) : false;
  };
  return {
    isShareNavigationTargetFocused: (href: string, pathname: string) =>
      href.split('?')[0] === pathname,
    navigationContainsShareGate: containsGate,
    parseShareHrefParams: (href: string) => {
      const query = href.slice(href.indexOf('?') + 1);
      const organizationId = new URLSearchParams(query).get('organizationId');
      return { organizationId: organizationId ?? undefined };
    },
    shareDeliveryShareId: (pending: Pending) => pending.shareId !== null,
    takePendingShareNavigation: () => {
      nav.takeCalls += 1;
      return nav.pending.shift() ?? null;
    },
  };
});

const mounted: TestRenderer.ReactTestRenderer[] = [];

function mount(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(SharePayloadNavigator));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

/** A fresh root-state object, so the navigator's effect re-runs on update. */
function commitState(renderer: TestRenderer.ReactTestRenderer, state: unknown): void {
  nav.rootState = state;
  act(() => {
    renderer.update(createElement(SharePayloadNavigator));
  });
}

beforeEach(() => {
  nav.ready = true;
  nav.pathname = '/home';
  // Mount behind the share gate, as in production: the pending share is
  // queued while the gate is open, so the mount effect must not take it
  // before `commitState` removes the gate below.
  nav.rootState = { routes: [{ name: 'share-gate' }] };
  nav.pending.length = 0;
  nav.takeCalls = 0;
  nav.push.mockClear();
  nav.setParams.mockClear();
});

afterEach(() => {
  while (mounted.length > 0) {
    const renderer = mounted.pop();
    if (renderer) {
      act(() => {
        renderer.unmount();
      });
    }
  }
});

describe('SharePayloadNavigator container readiness (KILO-APP-6VA)', () => {
  it('does not take the pending share when the container detached under a stale ready state', () => {
    const renderer = mount();
    nav.pathname = '/agent-chat/ses_1';
    nav.pending.push({
      href: '/agent-chat/ses_1?organizationId=org_1',
      shareId: 'share_1',
    });

    // The container detaches, but no state event has reached the ready
    // hook yet, so its state boolean still reads true on this commit.
    nav.ready = false;
    commitState(renderer, { routes: [{ name: 'agent-chat' }] });

    expect(nav.takeCalls).toBe(0);
    expect(nav.setParams).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();

    // Once the container is ready again, the next state commit delivers
    // the still-pending share to the focused target via setParams.
    nav.ready = true;
    act(() => {
      nav.emitState();
    });
    commitState(renderer, { routes: [{ name: 'agent-chat' }] });

    expect(nav.takeCalls).toBe(1);
    expect(nav.setParams).toHaveBeenCalledWith({
      shareId: 'share_1',
      organizationId: 'org_1',
      autoSend: undefined,
    });
    expect(nav.push).not.toHaveBeenCalled();
  });

  it('pushes the pending share only after the container is ready again', () => {
    const renderer = mount();
    nav.pending.push({ href: '/agent-chat/ses_2', shareId: 'share_2' });

    nav.ready = false;
    commitState(renderer, { routes: [{ name: 'home' }] });

    expect(nav.takeCalls).toBe(0);
    expect(nav.push).not.toHaveBeenCalled();

    nav.ready = true;
    commitState(renderer, { routes: [{ name: 'home' }] });

    expect(nav.takeCalls).toBe(1);
    expect(nav.push).toHaveBeenCalledWith('/agent-chat/ses_2');
    expect(nav.setParams).not.toHaveBeenCalled();
  });

  it('still waits for the share gate to leave the state before delivering', () => {
    const renderer = mount();
    nav.pending.push({ href: '/agent-chat/ses_3', shareId: 'share_3' });

    commitState(renderer, { routes: [{ name: 'share-gate' }] });
    expect(nav.takeCalls).toBe(0);
    expect(nav.push).not.toHaveBeenCalled();

    commitState(renderer, { routes: [{ name: 'home' }] });
    expect(nav.takeCalls).toBe(1);
    expect(nav.push).toHaveBeenCalledWith('/agent-chat/ses_3');
  });
});
