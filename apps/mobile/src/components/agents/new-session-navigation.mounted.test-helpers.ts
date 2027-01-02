import { type ComponentType, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it, vi } from 'vitest';

const state = {
  push: vi.fn((_href: unknown) => undefined),
  focusEffects: [] as (() => void)[],
  now: 1_700_000_000_000,
};

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: state.push }),
  useFocusEffect: (effect: () => void) => {
    state.focusEffects.push(effect);
  },
}));

export type NewSessionNavigationHarness = {
  nodesOfType: (type: string) => TestRenderer.ReactTestInstance[];
  entry: () => TestRenderer.ReactTestInstance;
  mount: (organizationId?: string | null) => Promise<void>;
  press: () => Promise<void>;
  doublePress: () => Promise<void>;
  regainFocus: () => Promise<void>;
  reset: () => void;
  cleanup: () => void;
};

export function createNewSessionNavigationHarness<
  P extends { organizationId: string | null },
>(options: {
  component: ComponentType<P>;
  entryType: string;
  entryLabel: string;
  pressSubject: string;
  extraProps?: (organizationId: string | null) => Omit<P, 'organizationId'>;
}): NewSessionNavigationHarness {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

  function nodesOfType(type: string): TestRenderer.ReactTestInstance[] {
    return renderer === undefined
      ? []
      : renderer.root.findAll(node => typeof node.type === 'string' && node.type === type);
  }

  function entry(): TestRenderer.ReactTestInstance {
    const nodes = nodesOfType(options.entryType);
    const node = nodes[0];
    if (nodes.length !== 1 || !node) {
      throw new Error(`Expected one ${options.entryLabel}, received ${nodes.length}`);
    }
    return node;
  }

  function pressHandler(): () => void {
    const handler: unknown = entry().props.onPress;
    if (typeof handler !== 'function') {
      throw new TypeError(`Expected the ${options.pressSubject} to carry a press handler`);
    }
    return handler as () => void;
  }

  async function doublePress(): Promise<void> {
    await act(async () => {
      const tap = pressHandler();
      tap();
      tap();
      await Promise.resolve();
    });
  }

  async function press(): Promise<void> {
    await act(async () => {
      pressHandler()();
      await Promise.resolve();
    });
  }

  async function regainFocus(): Promise<void> {
    await act(async () => {
      for (const effect of state.focusEffects) {
        effect();
      }
      await Promise.resolve();
    });
  }

  async function mount(organizationId: string | null = null): Promise<void> {
    await act(async () => {
      const extra = options.extraProps?.(organizationId) ?? {};
      const props = { organizationId, ...extra };
      renderer = TestRenderer.create(createElement(options.component, props as P));
      await Promise.resolve();
    });
  }

  function reset(): void {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    state.push.mockReset();
    state.focusEffects = [];
    state.now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => state.now);
  }

  function cleanup(): void {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
  }

  return { nodesOfType, entry, mount, press, doublePress, regainFocus, reset, cleanup };
}

export function describeSharedNewSessionNavigationCases(
  harness: NewSessionNavigationHarness
): void {
  it('opens the personal composer once', async () => {
    await harness.mount();

    await harness.press();

    expect(state.push).toHaveBeenCalledExactlyOnceWith('/(app)/agent-chat/new');
  });

  it('carries the organization context into the composer route', async () => {
    await harness.mount('org-1');

    await harness.press();

    expect(state.push).toHaveBeenCalledExactlyOnceWith(
      '/(app)/agent-chat/new?organizationId=org-1'
    );
  });

  it('pushes once on a fast double tap', async () => {
    await harness.mount('org-1');

    await harness.doublePress();

    expect(state.push).toHaveBeenCalledExactlyOnceWith(
      '/(app)/agent-chat/new?organizationId=org-1'
    );
  });

  it('pushes again on a tap after the guard window', async () => {
    await harness.mount();
    await harness.press();

    state.now += 1000;
    await harness.press();

    expect(state.push).toHaveBeenCalledTimes(2);
  });

  it('pushes again after the screen regains focus', async () => {
    await harness.mount();
    await harness.doublePress();
    await harness.regainFocus();

    await harness.press();

    expect(state.push).toHaveBeenCalledTimes(2);
  });
}
