import { createElement, type ReactElement } from 'react';
import { Easing } from 'react-native-reanimated';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Loader2 } from '@/components/ui/icons';
import { Skeleton } from './skeleton';
import { SpinningIcon } from './spinning-icon';

type Mutable = { initial: number; value: number };

const reanimated = vi.hoisted(() => ({
  mutables: [] as Mutable[],
  sharedValueCalls: 0,
  animatedStyleCalls: 0,
  repeats: [] as { animation: number; numberOfReps: number; reverse: boolean }[],
  timings: [] as { toValue: number; duration?: number; easing?: unknown }[],
  cancels: 0,
}));

const policy = vi.hoisted(() => ({ reducedMotion: false }));

vi.mock('react-native', () => ({
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/lib/utils', () => ({
  cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' '),
}));
vi.mock('@/components/ui/icons', () => ({ Loader2: 'Loader2' }));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({
    reducedMotion: policy.reducedMotion,
    scrollAnimated: !policy.reducedMotion,
  }),
}));
vi.mock('react-native-reanimated', () => {
  const linear = (value: number) => value;
  const ease = (value: number) => value;

  return {
    default: { View: 'Animated.View' },
    cancelAnimation: () => {
      reanimated.cancels += 1;
    },
    Easing: {
      ease,
      inOut: (easing: (value: number) => number) => easing,
      linear,
    },
    makeMutable: (initial: number) => {
      const mutable: Mutable = { initial, value: initial };
      reanimated.mutables.push(mutable);
      return mutable;
    },
    useAnimatedStyle: <T,>(factory: () => T): T => {
      reanimated.animatedStyleCalls += 1;
      return factory();
    },
    useSharedValue: (initial: number) => {
      reanimated.sharedValueCalls += 1;
      return { value: initial };
    },
    withRepeat: (animation: number, numberOfReps: number, reverse: boolean) => {
      reanimated.repeats.push({ animation, numberOfReps, reverse });
      return animation;
    },
    withTiming: (toValue: number, options?: { duration?: number; easing?: unknown }) => {
      reanimated.timings.push({
        duration: options?.duration,
        easing: options?.easing,
        toValue,
      });
      return toValue;
    },
  };
});

type Renderer = TestRenderer.ReactTestRenderer;

function renderSkeletons(count: number): ReactElement {
  return createElement(
    'Surface',
    null,
    Array.from({ length: count }, (_, index) => createElement(Skeleton, { key: index }))
  );
}

function renderSpinningIcons(count: number, spinning = true): ReactElement {
  return createElement(
    'Surface',
    null,
    Array.from({ length: count }, (_, index) =>
      createElement(SpinningIcon, {
        color: '#123456',
        icon: Loader2,
        key: index,
        size: 16,
        spinning,
      })
    )
  );
}

function renderSpinningIcon(spinning: boolean): ReactElement {
  return createElement(SpinningIcon, {
    color: '#123456',
    icon: Loader2,
    size: 16,
    spinning,
  });
}

async function mount(element: ReactElement): Promise<Renderer> {
  const holder: { renderer?: Renderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.renderer = TestRenderer.create(element);
  });
  const renderer = holder.renderer;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function update(renderer: Renderer, element: ReactElement): Promise<void> {
  await act(() => {
    renderer.update(element);
  });
}

async function unmount(renderer: Renderer): Promise<void> {
  await act(() => {
    renderer.unmount();
  });
}

beforeEach(() => {
  policy.reducedMotion = false;
  reanimated.sharedValueCalls = 0;
  reanimated.animatedStyleCalls = 0;
  reanimated.repeats.length = 0;
  reanimated.timings.length = 0;
  reanimated.cancels = 0;
});

let activeRenderer: Renderer | undefined = undefined;

afterEach(async () => {
  if (activeRenderer) {
    await unmount(activeRenderer);
    activeRenderer = undefined;
  }
});

describe('animation clock coalescing', () => {
  it('starts one shimmer and one pulse driver for many mounted Skeletons', async () => {
    const mutableCountBeforeMount = reanimated.mutables.length;
    const renderer = await mount(renderSkeletons(5));
    activeRenderer = renderer;

    expect(reanimated.repeats).toHaveLength(2);
    expect(reanimated.repeats.every(repeat => repeat.numberOfReps === -1)).toBe(true);
    expect(reanimated.timings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ duration: 1800, easing: Easing.ease, toValue: 1 }),
        expect.objectContaining({ duration: 850, easing: undefined, toValue: 1 }),
      ])
    );
    expect(
      reanimated.repeats
        .map(repeat => repeat.reverse)
        .sort((left, right) => Number(left) - Number(right))
    ).toEqual([false, true]);
    expect(reanimated.mutables).toHaveLength(mutableCountBeforeMount);

    await update(renderer, renderSkeletons(3));
    expect(reanimated.repeats).toHaveLength(2);
    expect(reanimated.cancels).toBe(0);

    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(2);
    const pulse = reanimated.mutables.find(mutable => mutable.initial === 0.4);
    expect(pulse?.value).toBe(0.4);
  });

  it('renders reduced-motion Skeletons without animation hooks or clocks', async () => {
    policy.reducedMotion = true;
    const renderer = await mount(createElement(Skeleton, { className: 'h-4' }));
    activeRenderer = renderer;

    expect(reanimated.sharedValueCalls).toBe(0);
    expect(reanimated.animatedStyleCalls).toBe(0);
    expect(reanimated.repeats).toHaveLength(0);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(0);
    expect(renderer.root.findAllByType('LinearGradient')).toHaveLength(0);
    const placeholder = renderer.root.findByType('View');
    expect(placeholder.props.className).toContain('opacity-70');

    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(0);
  });

  it('starts one rotation driver for many mounted SpinningIcons', async () => {
    const mutableCountBeforeMount = reanimated.mutables.length;
    const renderer = await mount(renderSpinningIcons(4));
    activeRenderer = renderer;

    expect(reanimated.repeats).toEqual([{ animation: 360, numberOfReps: -1, reverse: false }]);
    expect(reanimated.timings).toEqual([{ duration: 1000, easing: Easing.linear, toValue: 360 }]);
    expect(reanimated.sharedValueCalls).toBe(0);
    expect(reanimated.animatedStyleCalls).toBe(4);
    expect(reanimated.mutables).toHaveLength(mutableCountBeforeMount);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(4);
    expect(renderer.root.findAllByType('Loader2')).toHaveLength(4);

    await update(renderer, renderSpinningIcons(2));
    expect(reanimated.repeats).toHaveLength(1);
    expect(reanimated.cancels).toBe(0);

    const rotation = reanimated.mutables.find(mutable => mutable.value === 360);
    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(1);
    expect(rotation?.value).toBe(0);
  });

  it('renders static SpinningIcons as a bare icon with no animation hooks', async () => {
    const renderer = await mount(renderSpinningIcon(false));
    activeRenderer = renderer;

    expect(reanimated.sharedValueCalls).toBe(0);
    expect(reanimated.animatedStyleCalls).toBe(0);
    expect(reanimated.repeats).toHaveLength(0);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(0);
    expect(renderer.root.findAllByType('Loader2')).toHaveLength(1);

    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(0);
  });

  it('renders reduced-motion SpinningIcons as a bare icon with no animation hooks', async () => {
    policy.reducedMotion = true;
    const renderer = await mount(renderSpinningIcon(true));
    activeRenderer = renderer;

    expect(reanimated.sharedValueCalls).toBe(0);
    expect(reanimated.animatedStyleCalls).toBe(0);
    expect(reanimated.repeats).toHaveLength(0);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(0);
    expect(renderer.root.findAllByType('Loader2')).toHaveLength(1);

    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(0);
  });

  it('releases and reacquires the rotation clock across toggles', async () => {
    const renderer = await mount(renderSpinningIcon(true));
    activeRenderer = renderer;
    expect(reanimated.repeats).toHaveLength(1);

    await update(renderer, renderSpinningIcon(false));
    expect(reanimated.repeats).toHaveLength(1);
    expect(reanimated.cancels).toBe(1);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(0);

    await update(renderer, renderSpinningIcon(true));
    expect(reanimated.repeats).toHaveLength(2);
    expect(reanimated.cancels).toBe(1);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(1);

    await update(renderer, renderSpinningIcon(true));
    expect(reanimated.repeats).toHaveLength(2);

    policy.reducedMotion = true;
    await update(renderer, renderSpinningIcon(true));
    expect(reanimated.repeats).toHaveLength(2);
    expect(reanimated.cancels).toBe(2);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(0);

    policy.reducedMotion = false;
    await update(renderer, renderSpinningIcon(true));
    expect(reanimated.repeats).toHaveLength(3);
    expect(reanimated.cancels).toBe(2);
    expect(renderer.root.findAllByType('Animated.View')).toHaveLength(1);

    await unmount(renderer);
    activeRenderer = undefined;
    expect(reanimated.cancels).toBe(3);
  });
});
