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

type NewSessionNavigator = ReturnType<typeof useNewSessionNavigator>;

function Consumer({ slot }: Readonly<{ slot: { navigator?: NewSessionNavigator } }>) {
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

function openFor(slot: { navigator?: NewSessionNavigator }, organizationId: string | null): void {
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
  it('shares one push window across consumers under a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: NewSessionNavigator } = {};
    const second: { navigator?: NewSessionNavigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openFor(first, 'org_abc');
    openFor(second, 'org_abc');

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(getNewAgentSessionPath('org_abc'));
    act(() => {
      renderer.unmount();
    });
  });

  it('re-arms after the guard window and after focus returns', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first: { navigator?: NewSessionNavigator } = {};
    const second: { navigator?: NewSessionNavigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openFor(first, 'org_abc');
    openFor(second, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(1);

    now += AGENT_SESSION_NAV_GUARD_MS;
    openFor(second, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(2);

    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    openFor(first, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(3);

    act(() => {
      renderer.unmount();
    });
  });

  it('does not re-arm the shared guard when another consumer mounts while focused', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: NewSessionNavigator } = {};
    const second: { navigator?: NewSessionNavigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
      </AgentSessionNavGuardProvider>
    );

    openFor(first, 'org_abc');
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
    openFor(second, 'org_abc');

    expect(router.push).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('releases the shared window when a dropped push is reset', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigator?: NewSessionNavigator } = {};
    const second: { navigator?: NewSessionNavigator } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openFor(first, 'org_abc');
    act(() => {
      second.navigator?.resetNewSessionGuard();
    });
    openFor(second, 'org_abc');

    expect(router.push).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('falls back to a local guard outside a provider', () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const slot: { navigator?: NewSessionNavigator } = {};
    const renderer = mount(<Consumer slot={slot} />);

    openFor(slot, 'org_abc');
    openFor(slot, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(1);

    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    openFor(slot, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(2);

    act(() => {
      renderer.unmount();
    });
  });
});
