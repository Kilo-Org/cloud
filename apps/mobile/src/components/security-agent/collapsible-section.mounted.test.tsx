/* eslint-disable typescript-eslint/no-deprecated, max-lines -- react-test-renderer is the DOM-free renderer for RN trees under vitest (node env, no jsdom); the section's motion, class and surface contracts share one harness. */

// Reduce-motion gate for the security-agent CollapsibleSection. When
// `useMotionPolicy()` reports reduced motion the chevron must jump to its
// target angle (no `withTiming`) and the panel must drop the `LinearTransition`
// layout animation and the content `FadeIn`; with normal motion the existing
// 200ms chevron timing, 200ms layout transition, and 150ms fade stay.
//
// The same file's shared disclosure primitives (`DisclosureLayout`, the height
// transition the session goal row reuses, and `DisclosureChevron`, the carat as
// its own pressable) carry the same gate.

import { type ComponentProps, type ElementType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { RowGroup } from '@/components/ui/row-group';

import { CollapsibleSection, DisclosureChevron, DisclosureLayout } from './collapsible-section';

const policy = vi.hoisted(() => ({ reducedMotion: false }));
const reanimated = vi.hoisted(() => ({
  withTiming: vi.fn((value: number, config: unknown) => ({ __timing: true, value, config })),
  sharedValues: [] as { value: unknown }[],
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/icons', () => ({ ChevronDown: 'ChevronDown' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({
    reducedMotion: policy.reducedMotion,
    scrollAnimated: !policy.reducedMotion,
  }),
  selectReducedMotionEntrance: <T,>(reducedMotion: boolean, entrance: T) =>
    reducedMotion ? undefined : entrance,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useSharedValue: (value: unknown) => {
    const holder = { value };
    reanimated.sharedValues.push(holder);
    return holder;
  },
  useAnimatedStyle: () => ({}),
  withTiming: reanimated.withTiming,
  FadeIn: { duration: (ms: number) => ({ __fadeIn: ms }) },
  LinearTransition: { duration: (ms: number) => ({ __linearTransition: ms }) },
}));

const BODY_CLASSES = 'gap-3 pt-3';
const SURFACE_CLASSES = 'rounded-xl bg-secondary overflow-hidden';
const SURFACE_BODY_CLASSES = 'gap-3 pb-3';
const SECTION_BODY = 'section body';

let mounted: ReactTestRenderer | undefined = undefined;

function mountSection(
  props: Partial<Omit<ComponentProps<typeof CollapsibleSection>, 'children'>> = {},
  children: ReactNode = SECTION_BODY
): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      <CollapsibleSection title="Source" {...props}>
        {children}
      </CollapsibleSection>
    );
  });
  if (!mounted) {
    throw new Error('CollapsibleSection did not mount');
  }
  return mounted;
}

/** The section's own animated frame: `DisclosureLayout` wraps everything, so it
 *  is the first `Animated.View` in the tree (the carat and body are inside). */
function layoutView(renderer: ReactTestRenderer) {
  const [first] = renderer.root.findAll(node => node.type === ('Animated.View' as ElementType));
  if (!first) {
    throw new Error('the section did not render its layout frame');
  }
  return first;
}

/** The single `Animated.View` rendered with the given resolved className. */
function animatedView(renderer: ReactTestRenderer, className: string) {
  return renderer.root.find(
    node => node.type === ('Animated.View' as ElementType) && node.props.className === className
  );
}

/** How many `Animated.View`s resolve to the given className (0 when collapsed). */
function animatedViewCount(renderer: ReactTestRenderer, className: string) {
  return renderer.root.findAll(
    node => node.type === ('Animated.View' as ElementType) && node.props.className === className
  ).length;
}

function title(renderer: ReactTestRenderer) {
  return renderer.root.findByType('Text' as ElementType);
}

function pressableNode(renderer: ReactTestRenderer) {
  return renderer.root.findByType('Pressable' as ElementType);
}

function toggle(renderer: ReactTestRenderer) {
  const pressable = renderer.root.findByType('Pressable' as ElementType);
  act(() => {
    (pressable.props.onPress as () => void)();
  });
  return pressable;
}

/** The rotation shared value is the only one the section creates; each render
 *  asks for it again, so the last holder belongs to the newest commit. */
function rotationValue(): unknown {
  const holder = reanimated.sharedValues.at(-1);
  if (!holder) {
    throw new Error('the section did not create a shared value');
  }
  return holder.value;
}

describe('CollapsibleSection reduce-motion gate', () => {
  beforeEach(() => {
    policy.reducedMotion = false;
    reanimated.sharedValues = [];
    reanimated.withTiming.mockClear();
  });

  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
  });

  it('drops the layout transition, content fade, and chevron timing under reduced motion', () => {
    policy.reducedMotion = true;
    const renderer = mountSection();

    expect(layoutView(renderer).props.layout).toBeUndefined();
    expect(reanimated.withTiming).not.toHaveBeenCalled();
    expect(rotationValue()).toBe(0);

    toggle(renderer);
    expect(animatedView(renderer, BODY_CLASSES).props.entering).toBeUndefined();
    expect(reanimated.withTiming).not.toHaveBeenCalled();
    expect(rotationValue()).toBe(180);

    // Collapsing jumps back without a timing animation.
    toggle(renderer);
    expect(reanimated.withTiming).not.toHaveBeenCalled();
    expect(rotationValue()).toBe(0);
  });

  it('applies the initial rotation from defaultExpanded without a timing animation', () => {
    policy.reducedMotion = true;
    const renderer = mountSection({ defaultExpanded: true });

    expect(rotationValue()).toBe(180);
    expect(reanimated.withTiming).not.toHaveBeenCalled();
    expect(animatedView(renderer, BODY_CLASSES).props.entering).toBeUndefined();
  });

  it('keeps the 200ms timing, layout transition, and 150ms fade with normal motion', () => {
    policy.reducedMotion = false;
    const renderer = mountSection();

    expect(layoutView(renderer).props.layout).toEqual({ __linearTransition: 200 });

    toggle(renderer);
    expect(animatedView(renderer, BODY_CLASSES).props.entering).toEqual({ __fadeIn: 150 });
    expect(reanimated.withTiming).toHaveBeenCalledWith(180, { duration: 200 });
    expect(rotationValue()).toEqual({ __timing: true, value: 180, config: { duration: 200 } });

    toggle(renderer);
    expect(reanimated.withTiming).toHaveBeenLastCalledWith(0, { duration: 200 });
  });
});

describe('CollapsibleSection controlled expanded state and class overrides', () => {
  beforeEach(() => {
    policy.reducedMotion = false;
    reanimated.sharedValues = [];
    reanimated.withTiming.mockClear();
  });

  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
  });

  it('renders the controlled value and only the parent can change it', () => {
    const onToggle = vi.fn<() => void>();
    const renderer = mountSection({ expanded: true, onToggle });

    expect(title(renderer).props.children).toBe('Source');
    expect(pressableNode(renderer).props.accessibilityState).toEqual({ expanded: true });
    expect(animatedViewCount(renderer, BODY_CLASSES)).toBe(1);

    // A press notifies the parent but leaves the rendered state where the
    // parent put it — the section never flips its own controlled state.
    toggle(renderer);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(pressableNode(renderer).props.accessibilityState).toEqual({ expanded: true });
    expect(animatedViewCount(renderer, BODY_CLASSES)).toBe(1);

    // The parent flipping the prop is what collapses the section.
    act(() => {
      renderer.update(
        <CollapsibleSection title="Source" expanded={false} onToggle={onToggle}>
          {SECTION_BODY}
        </CollapsibleSection>
      );
    });
    expect(pressableNode(renderer).props.accessibilityState).toEqual({ expanded: false });
    expect(animatedViewCount(renderer, BODY_CLASSES)).toBe(0);
    expect(title(renderer).props.children).toBe('Source');
  });

  it('keeps the title and reports collapsed for expanded={false}', () => {
    const renderer = mountSection({ expanded: false });

    // Collapsed means reduced, never deleted: the title row stays.
    expect(title(renderer).props.children).toBe('Source');
    expect(pressableNode(renderer).props.accessibilityState).toEqual({ expanded: false });
    expect(animatedViewCount(renderer, BODY_CLASSES)).toBe(0);
  });

  it('skips the entrance animation for an already-expanded body when asked', () => {
    const renderer = mountSection({ expanded: true, animateInitialExpanded: false });
    expect(animatedView(renderer, BODY_CLASSES).props.entering).toBeUndefined();

    act(() => {
      renderer.update(
        <CollapsibleSection title="Source" expanded={false} animateInitialExpanded={false}>
          {SECTION_BODY}
        </CollapsibleSection>
      );
    });
    act(() => {
      renderer.update(
        <CollapsibleSection title="Source" expanded animateInitialExpanded={false}>
          {SECTION_BODY}
        </CollapsibleSection>
      );
    });

    // A later expansion is a user-visible change and fades in as before.
    expect(animatedView(renderer, BODY_CLASSES).props.entering).toEqual({ __fadeIn: 150 });
  });

  it('fades an initially expanded body in by default', () => {
    const renderer = mountSection({ expanded: true });

    expect(animatedView(renderer, BODY_CLASSES).props.entering).toEqual({ __fadeIn: 150 });
  });

  it('merges titleClassName and contentClassName through cn', () => {
    const renderer = mountSection({
      expanded: true,
      titleClassName: 'text-base font-semibold',
      contentClassName: 'bg-card p-4 gap-3',
    });

    expect(title(renderer).props.className).toBe(
      'flex-1 text-sm font-medium text-base font-semibold'
    );
    expect(animatedView(renderer, 'gap-3 pt-3 bg-card p-4 gap-3')).toBeDefined();
  });

  it('draws the body on the header surface only with bodyOnSurface', () => {
    // Default: the header is a row group of its own and the body sits on the
    // page below it, because those children bring their own surface.
    const pageSection = mountSection({ expanded: true });
    expect(pageSection.root.findAllByType(RowGroup)).toHaveLength(1);
    expect(animatedView(pageSection, BODY_CLASSES)).toBeDefined();

    // A surface body belongs to the header's card: one surface holds both, so
    // no row group and no hairline splits them, and the body starts at the
    // header row's own bottom edge at the body's inner gap.
    const surfaceSection = mountSection({ expanded: true, bodyOnSurface: true });
    expect(surfaceSection.root.findAllByType(RowGroup)).toHaveLength(0);
    const surfaces = surfaceSection.root.findAll(
      node => node.type === ('View' as ElementType) && node.props.className === SURFACE_CLASSES
    );
    expect(surfaces).toHaveLength(1);
    const [surface] = surfaces;
    if (!surface) {
      throw new Error('the surface body did not render the header and its body in one card');
    }
    expect(surface.findAllByType('Pressable' as ElementType)).toHaveLength(1);
    expect(surface.findAll(node => node.children.includes(SECTION_BODY)).length).toBeGreaterThan(0);
    expect(animatedView(surfaceSection, SURFACE_BODY_CLASSES)).toBeDefined();

    // The gap under the title is the header row's own doing: it gives up its
    // bottom padding for this variant, and it keeps that padding when the body
    // is closed, so the title never moves. A page body keeps the full `py-3`.
    expect(pressableNode(surfaceSection).props.className).toContain('py-3');
    expect(pressableNode(surfaceSection).props.className).toContain('pb-0');
    expect(pressableNode(mountSection({ bodyOnSurface: true })).props.className).toContain('pb-0');
    expect(pressableNode(pageSection).props.className).toContain('py-3');
    expect(pressableNode(pageSection).props.className).not.toContain('pb-0');
  });
});

describe('CollapsibleSection animateLayout opt-out', () => {
  // A section whose siblings above it mount or resize asynchronously must not
  // carry the layout transition: the transition paints the box at its
  // pre-change position and covers the sibling that moved (the new-session
  // branch row above the connect card). The opt-out drops only the transition.
  beforeEach(() => {
    policy.reducedMotion = false;
    reanimated.sharedValues = [];
    reanimated.withTiming.mockClear();
  });

  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
  });

  it('drops the layout transition while keeping the title, body, and controlled toggle', () => {
    const onToggle = vi.fn<() => void>();
    const renderer = mountSection({ expanded: true, onToggle, animateLayout: false });

    expect(layoutView(renderer).props.layout).toBeUndefined();
    expect(title(renderer).props.children).toBe('Source');
    expect(animatedViewCount(renderer, BODY_CLASSES)).toBe(1);

    const pressable = toggle(renderer);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(pressable.props.accessibilityState).toEqual({ expanded: true });
  });

  it('keeps the layout transition by default', () => {
    const renderer = mountSection();

    expect(layoutView(renderer).props.layout).toEqual({ __linearTransition: 200 });
  });
});

/** The goal row's carat pressable, mounted on its own. */
function mountChevron(
  props: Partial<ComponentProps<typeof DisclosureChevron>> = {}
): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      <DisclosureChevron
        expanded={false}
        label="expand goal"
        onPress={vi.fn<() => void>()}
        {...props}
      />
    );
  });
  if (!mounted) {
    throw new Error('DisclosureChevron did not mount');
  }
  return mounted;
}

function mountLayout(className: string): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      <DisclosureLayout className={className}>{SECTION_BODY}</DisclosureLayout>
    );
  });
  if (!mounted) {
    throw new Error('DisclosureLayout did not mount');
  }
  return mounted;
}

describe('shared disclosure primitives', () => {
  beforeEach(() => {
    policy.reducedMotion = false;
    reanimated.sharedValues = [];
    reanimated.withTiming.mockClear();
  });

  afterEach(() => {
    act(() => mounted?.unmount());
    mounted = undefined;
  });

  it('points the carat up while collapsed and down while expanded', () => {
    mountChevron({ expanded: false });
    expect(reanimated.withTiming).toHaveBeenCalledWith(180, { duration: 200 });
    expect(rotationValue()).toEqual({ __timing: true, value: 180, config: { duration: 200 } });
    act(() => mounted?.unmount());

    reanimated.sharedValues = [];
    reanimated.withTiming.mockClear();

    mountChevron({ expanded: true });
    expect(reanimated.withTiming).toHaveBeenCalledWith(0, { duration: 200 });
  });

  it('is its own pressable carrying the disclosure label, state, and touch target', () => {
    const onPress = vi.fn<() => void>();
    const renderer = mountChevron({ expanded: true, onPress });
    const pressable = renderer.root.findByType('Pressable' as ElementType);

    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityState).toEqual({ expanded: true });
    expect(pressable.props.accessibilityLabel).toBe('expand goal');
    expect(pressable.props.hitSlop).toBe(12);

    act(() => {
      (pressable.props.onPress as () => void)();
    });
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('jumps the carat to the angle under reduced motion and keeps its contract', () => {
    policy.reducedMotion = true;
    const renderer = mountChevron({ expanded: false });

    expect(reanimated.withTiming).not.toHaveBeenCalled();
    expect(rotationValue()).toBe(180);
    expect(renderer.root.findByType('Pressable' as ElementType).props.accessibilityState).toEqual({
      expanded: false,
    });
  });

  it('animates the layout with normal motion and drops the transition under reduced motion', () => {
    const animated = mountLayout('min-h-12');
    expect(animatedView(animated, 'min-h-12').props.layout).toEqual({ __linearTransition: 200 });
    act(() => mounted?.unmount());

    policy.reducedMotion = true;
    const reduced = mountLayout('min-h-12');
    expect(animatedView(reduced, 'min-h-12').props.layout).toBeUndefined();
  });
});
