import { type ReactElement, useEffect } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_SESSION_NAV_GUARD_MS } from '@/components/agents/agent-session-nav-guard';
import { AgentSessionNavGuardProvider } from '@/components/agents/agent-session-nav-guard-context';
import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import { getNewAgentSessionPath } from '@/components/agents/session-list-routes';
import { useAgentSessionNavigator } from '@/components/agents/use-agent-session-navigator';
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

type Navigate = ReturnType<typeof useAgentSessionNavigator>;

function Consumer({ slot }: Readonly<{ slot: { navigate?: Navigate } }>) {
  const navigate = useAgentSessionNavigator();
  useEffect(() => {
    slot.navigate = navigate;
  }, [navigate, slot]);
  return null;
}

type OpenNewSession = ReturnType<typeof useNewSessionNavigator>['openNewSession'];

function NewSessionConsumer({ slot }: Readonly<{ slot: { openNewSession?: OpenNewSession } }>) {
  const { openNewSession } = useNewSessionNavigator();
  useEffect(() => {
    slot.openNewSession = openNewSession;
  }, [openNewSession, slot]);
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

function navigateWith(slot: { navigate?: Navigate }, ...args: Parameters<Navigate>): void {
  const navigate = slot.navigate;
  if (!navigate) {
    throw new Error('navigator was not captured');
  }
  act(() => {
    navigate(...args);
  });
}

function openNewSessionWith(
  slot: { openNewSession?: OpenNewSession },
  organizationId: string | null
) {
  const openNewSession = slot.openNewSession;
  if (!openNewSession) {
    throw new Error('new-session navigator was not captured');
  }
  act(() => {
    openNewSession(organizationId);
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

describe('useAgentSessionNavigator', () => {
  it('shares one push window across consumers under a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigate?: Navigate } = {};
    const second: { navigate?: Navigate } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    navigateWith(first, 'ses_first');
    navigateWith(second, 'ses_second', 'org_abc', 'Second');

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(getAgentSessionPath('ses_first'));
    act(() => {
      renderer.unmount();
    });
  });

  it('re-arms after the guard window and after focus returns', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first: { navigate?: Navigate } = {};
    const second: { navigate?: Navigate } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
        <Consumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    navigateWith(first, 'ses_first');
    navigateWith(second, 'ses_first');
    expect(router.push).toHaveBeenCalledTimes(1);

    now += AGENT_SESSION_NAV_GUARD_MS;
    navigateWith(second, 'ses_first');
    expect(router.push).toHaveBeenCalledTimes(2);

    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    navigateWith(first, 'ses_first');
    expect(router.push).toHaveBeenCalledTimes(3);

    act(() => {
      renderer.unmount();
    });
  });

  it('does not re-arm the shared guard when another consumer mounts while focused', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { navigate?: Navigate } = {};
    const second: { navigate?: Navigate } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={first} />
      </AgentSessionNavGuardProvider>
    );

    navigateWith(first, 'ses_first');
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
    // The screen is already focused, so the newly mounted consumer's focus
    // effect runs immediately.
    act(() => {
      for (const effect of focusEffects.slice(mountedEffects)) {
        effect();
      }
    });
    navigateWith(second, 'ses_second');

    expect(router.push).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps separate providers independent', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const left: { navigate?: Navigate } = {};
    const right: { navigate?: Navigate } = {};
    const renderer = mount(
      <>
        <AgentSessionNavGuardProvider>
          <Consumer slot={left} />
        </AgentSessionNavGuardProvider>
        <AgentSessionNavGuardProvider>
          <Consumer slot={right} />
        </AgentSessionNavGuardProvider>
      </>
    );

    navigateWith(left, 'ses_left');
    navigateWith(right, 'ses_right');

    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenNthCalledWith(1, getAgentSessionPath('ses_left'));
    expect(router.push).toHaveBeenNthCalledWith(2, getAgentSessionPath('ses_right'));
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps destination parameters for session pushes', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const slot: { navigate?: Navigate } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <Consumer slot={slot} />
      </AgentSessionNavGuardProvider>
    );

    navigateWith(slot, 'ses_123', 'org_abc', 'My task');

    expect(router.push).toHaveBeenCalledWith(getAgentSessionPath('ses_123', 'org_abc', 'My task'));
    act(() => {
      renderer.unmount();
    });
  });

  it('falls back to a local guard outside a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const slot: { navigate?: Navigate } = {};
    const renderer = mount(<Consumer slot={slot} />);

    navigateWith(slot, 'ses_bare');
    navigateWith(slot, 'ses_bare');

    expect(router.push).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('shares one push window across new-session composer entry points under a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const first: { openNewSession?: OpenNewSession } = {};
    const second: { openNewSession?: OpenNewSession } = {};
    const renderer = mount(
      <AgentSessionNavGuardProvider>
        <NewSessionConsumer slot={first} />
        <NewSessionConsumer slot={second} />
      </AgentSessionNavGuardProvider>
    );

    openNewSessionWith(first, null);
    openNewSessionWith(second, 'org_abc');

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(getNewAgentSessionPath(null));
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps a local new-session guard and focus reset outside a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const slot: { openNewSession?: OpenNewSession } = {};
    const renderer = mount(<NewSessionConsumer slot={slot} />);

    openNewSessionWith(slot, 'org_abc');
    openNewSessionWith(slot, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(1);

    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    openNewSessionWith(slot, 'org_abc');
    expect(router.push).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('re-arms the local fallback on focus outside a provider', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const slot: { navigate?: Navigate } = {};
    const renderer = mount(<Consumer slot={slot} />);

    navigateWith(slot, 'ses_bare');
    act(() => {
      for (const effect of focusEffects) {
        effect();
      }
    });
    navigateWith(slot, 'ses_bare');

    expect(router.push).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });
});
