import { type ReactElement, useEffect } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_SESSION_NAV_GUARD_MS } from '@/components/agents/agent-session-nav-guard';
import { AgentSessionNavGuardProvider } from '@/components/agents/agent-session-nav-guard-context';
import { getNewAgentSessionPath } from '@/components/agents/session-list-routes';
import { useNewSessionNavigator } from '@/components/agents/use-new-session-navigator';

const router = vi.hoisted(() => ({ push: vi.fn() }));
const focusEffects = vi.hoisted(() => [] as (() => void)[]);

vi.mock('expo-router', () => ({
  useRouter: () => router,
  // Mirrors React Navigation: a focused screen runs a mounted consumer's
  // effect, and a re-render with the same callback does not register again.
  useFocusEffect: (effect: () => void) => {
    if (!focusEffects.includes(effect)) {
      focusEffects.push(effect);
    }
  },
}));

type Navigator = ReturnType<typeof useNewSessionNavigator>;

function Consumer({ slot }: Readonly<{ slot: { navigator?: Navigator } }>) {
  const navigator = useNewSessionNavigator();
  useEffect(() => {
    slot.navigator = navigator;
  }, [navigator, slot]);
  return null;
}

function mount(children: ReactElement) {
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(children);
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function openWith(slot: { navigator?: Navigator }, organizationId: string | null = null): void {
  const navigator = slot.navigator;
  if (!navigator) {
    throw new Error('navigator was not captured');
  }
  act(() => {
    navigator.openNewSession(organizationId);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  router.push.mockReset();
  focusEffects.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useNewSessionNavigator', () => {
  it('shares one push window across sibling entry points under a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: Navigator } = {};
    const second: { navigator?: Navigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openWith(first);
    openWith(second);

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(getNewAgentSessionPath(null));
    act(() => {
      renderer.unmount();
    });
  });

  it('does not re-arm the shared guard when another consumer mounts while focused', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: Navigator } = {};
    const second: { navigator?: Navigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
      </AgentSessionNavGuardProvider>
    );

    openWith(first);
    expect(router.push).toHaveBeenCalledTimes(1);

    const mountedEffects = focusEffects.length;
    act(() => {
      renderer.update(
        <AgentSessionNavGuardProvider>
          <Consumer slot={first} />
          <Consumer slot={second} />
        </AgentSessionNavGuardProvider>
      );
    });
    act(() => {
      for (const effect of focusEffects.slice(mountedEffects)) {
        effect();
      }
    });
    openWith(second);

    expect(router.push).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('clears the shared guard when a dropped push is reset', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: Navigator } = {};
    const second: { navigator?: Navigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openWith(first);
    expect(router.push).toHaveBeenCalledTimes(1);
    act(() => {
      first.navigator?.resetNewSessionGuard();
    });
    openWith(second);

    expect(router.push).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('falls back to a local guard outside a provider and re-arms on focus', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const slot: { navigator?: Navigator } = {};
    const renderer = mount(<Consumer slot={slot} />);

    openWith(slot);
    openWith(slot);
    expect(router.push).toHaveBeenCalledTimes(1);

    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    openWith(slot);
    expect(router.push).toHaveBeenCalledTimes(2);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps destination parameters and re-arms after the guard window', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const slot: { navigator?: Navigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={slot} />
      </AgentSessionNavGuardProvider>
    );

    openWith(slot, 'org_123');
    expect(router.push).toHaveBeenCalledWith(getNewAgentSessionPath('org_123'));

    now += AGENT_SESSION_NAV_GUARD_MS;
    act(() => {
      slot.navigator?.openNewSessionHref(getNewAgentSessionPath('org_456'));
    });
    expect(router.push).toHaveBeenLastCalledWith(getNewAgentSessionPath('org_456'));
    expect(router.push).toHaveBeenCalledTimes(2);

    act(() => {
      renderer.unmount();
    });
  });
});
