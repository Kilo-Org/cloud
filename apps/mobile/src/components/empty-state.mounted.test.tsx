// The centered empty state yields its decorative icon when the band it is being
// centered in cannot hold the full form, and keeps it when the band is tall.
// The scroller that owns the band publishes whether it is short (a phone held
// sideways) and the state only reads the answer; a caller that measured its own
// clear region passes `compact` and owns the presentation decision instead (the
// Agents screen does). Device defect e4/e8: on the Agents no-match state the
// full stack (icon bubble + copy + action) overflowed the band above the fixed
// bottom tab bar, so the copy and the Clear-search action sat under the bar —
// whose overlay owns the taps there — and only a scroll brought them back. The
// compact form drops the decorative bubble and halves the gaps; the title, the
// description and the action all stay.

import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { SearchX } from '@/components/ui/icons';

import { EmptyState, StateAction } from './empty-state';

type Mounted = Awaited<ReturnType<typeof renderWithProviders>>;

// The scroller owns the band and publishes whether it is short; the state only
// reads the answer.
const band = vi.hoisted(() => ({ short: false }));

vi.mock('react-native', () => ({
  View: 'View',
  // EmptyState reads the scheme for its dark disc and glyph ink. These cases
  // pin the light presentation; the dark disc is measured in the design gate.
  useColorScheme: () => 'light',
}));
vi.mock('@/lib/utils', () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(' ') }));
vi.mock('@/components/centered-state', () => ({
  CenteredState: (props: { children: ReactNode }) =>
    createElement('CenteredState', null, props.children),
}));
vi.mock('@/components/centered-state-band', () => ({
  useShortCenteredBand: () => band.short,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ SearchX: 'SearchX' }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: {
    accessibilityLabel?: string;
    accessibilityState?: { busy?: boolean };
    onPress?: () => void;
    children?: ReactNode;
  }) => createElement('Button', props),
}));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#777777',
    primaryForeground: '#ffffff',
    foreground: '#111111',
  }),
  useMutedDisabledInk: () => '#777777',
}));

const action = createElement('Button', null, 'Clear search');

type Host = { props: { className?: string } };

async function mount() {
  const mounted = await renderWithProviders(
    <EmptyState
      icon={SearchX}
      title="No sessions match"
      description="Try a different search term."
      compactTitleClassName="text-destructive"
      action={action}
    />
  );
  // The `CenteredState` mock renders its children; the state's body is the
  // surface, and the stack inside it carries the gap classes the short band
  // tightens.
  const content = mounted.renderer.root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'View' &&
      typeof node.props.className === 'string' &&
      /(?:^|\s)gap-[24](?:\s|$)/.test(node.props.className)
  )[0] as Host | undefined;
  if (!content) {
    throw new Error('the empty state body did not render');
  }
  return { mounted, content };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  band.short = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EmptyState in a centered band', () => {
  it('keeps the icon bubble and the full gaps in a tall band', async () => {
    const { mounted, content } = await mount();

    expect(content.props.className).toContain('gap-4');
    expect(content.props.className).not.toContain('gap-2');
    expect(mounted.renderer.root.findAllByType('SearchX')).toHaveLength(1);

    mounted.unmount();
  });

  it('drops the bubble and tightens the gaps in a short band', async () => {
    band.short = true;

    const { mounted, content } = await mount();

    expect(content.props.className).toContain('gap-2');
    expect(content.props.className).not.toContain('gap-4');
    // The state itself is intact: its title, its copy and its action all stay.
    expect(mounted.renderer.root.findAllByType('SearchX')).toHaveLength(0);
    const texts = mounted.renderer.root
      .findAllByType('Text')
      .map(node => node.props.children)
      .join('\n');
    expect(texts).toContain('No sessions match');
    expect(texts).toContain('Try a different search term.');
    expect(mounted.renderer.root.findAllByType('Button')).toHaveLength(1);

    mounted.unmount();
  });

  it('keeps the full stack for a state the caller lays out itself', async () => {
    band.short = true;

    const mounted = await renderWithProviders(
      <EmptyState
        icon={SearchX}
        title="No sessions match"
        description="Try a different search term."
        placement="top"
      />
    );

    expect(mounted.renderer.root.findAllByType('SearchX')).toHaveLength(1);
    expect(mounted.renderer.root.findAllByType('CenteredState')).toHaveLength(0);

    mounted.unmount();
  });
});

const ICON_BUBBLE_CLASS = 'h-14 w-14';

async function bodyFor(props: Partial<Parameters<typeof EmptyState>[0]>) {
  const mounted = await renderWithProviders(
    <EmptyState icon={SearchX} title="Nothing here" description="Nothing to show." {...props} />
  );
  const content = mounted.renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'View'
  )[0] as Host | undefined;
  if (!content) {
    throw new Error('the empty state body did not render');
  }
  const { className } = content.props;
  mounted.unmount();
  return className;
}

describe('EmptyState page gutter', () => {
  // One rule for every caller: the state owns the 14pt gutter only where it is
  // the full-bleed content of its surface. A state laid out inside a body, a
  // card or a list header that already insets must draw none — its own inset
  // put the copy at 28pt, and callers were cancelling it with `px-0`.
  it('draws the gutter for a centered state, whose surface does not', async () => {
    expect(await bodyFor({})).toContain('px-4');
  });

  it('draws no gutter for a state the caller lays out in a body', async () => {
    expect(await bodyFor({ placement: 'top' })).not.toContain('px-4');
    expect(await bodyFor({ placement: 'static' })).not.toContain('px-4');
  });

  it('draws the gutter for a top state that is its surface full-bleed content', async () => {
    expect(await bodyFor({ placement: 'top', inset: 'gutter' })).toContain('px-4');
    expect(await bodyFor({ placement: 'static', inset: 'gutter' })).toContain('px-4');
  });

  it('leaves the gutter to a centered state the container already insets', async () => {
    expect(await bodyFor({ inset: 'none' })).not.toContain('px-4');
  });
});

function presentationEmptyState(compact: boolean) {
  return (
    <EmptyState
      icon={SearchX}
      title="No sessions match"
      description="Try a different search term."
      compact={compact}
      action={createElement('Action')}
    />
  );
}

function presentationTexts(mounted: Mounted) {
  return mounted.renderer.root
    .findAllByType('Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

function iconBubbles(mounted: Mounted) {
  return mounted.renderer.root
    .findAllByType('View')
    .filter(node => typeof node.props.className === 'string')
    .filter(node => (node.props.className as string).includes(ICON_BUBBLE_CLASS));
}

function assertKeptContent(mounted: Mounted) {
  expect(presentationTexts(mounted)).toContain('No sessions match');
  expect(presentationTexts(mounted)).toContain('Try a different search term.');
  expect(mounted.renderer.root.findAllByType('Action')).toHaveLength(1);
}

describe('EmptyState presentation', () => {
  it('renders the icon bubble in the full presentation', async () => {
    const mounted = await renderWithProviders(presentationEmptyState(false));
    expect(mounted.renderer.root.findAllByType(SearchX)).toHaveLength(1);
    expect(iconBubbles(mounted)).toHaveLength(1);
    assertKeptContent(mounted);
    mounted.unmount();
  });

  it('drops the icon in the compact presentation and keeps the title, hint and action', async () => {
    const mounted = await renderWithProviders(presentationEmptyState(true));
    expect(mounted.renderer.root.findAllByType(SearchX)).toHaveLength(0);
    expect(iconBubbles(mounted)).toHaveLength(0);
    assertKeptContent(mounted);
    mounted.unmount();
  });

  it('keeps the description node a caller owns in the compact presentation', async () => {
    const description: ReactNode = createElement('AccessibleStatus', null, 'offline');
    const mounted = await renderWithProviders(
      <EmptyState icon={SearchX} title="No sessions match" description={description} compact />
    );
    expect(mounted.renderer.root.findAllByType('AccessibleStatus')).toHaveLength(1);
    mounted.unmount();
  });

  it('centres the title and tints it only in the compact form', async () => {
    const title = (mounted: Mounted) =>
      mounted.renderer.root
        .findAllByType('Text')
        .find(node => node.props.children === 'No sessions match');

    const full = await mount();
    expect(title(full.mounted)?.props.className).toContain('text-center');
    // The icon bubble is present here and carries the cue, so the title stays neutral.
    expect(title(full.mounted)?.props.className).not.toContain('text-destructive');
    full.mounted.unmount();

    band.short = true;
    const compact = await mount();
    expect(title(compact.mounted)?.props.className).toContain('text-center');
    expect(title(compact.mounted)?.props.className).toContain('text-destructive');
    compact.mounted.unmount();
  });

  it('lets a caller that measured its own clear region override a tall band', async () => {
    const mounted = await renderWithProviders(presentationEmptyState(true));
    expect(band.short).toBe(false);
    expect(mounted.renderer.root.findAllByType(SearchX)).toHaveLength(0);
    assertKeptContent(mounted);
    mounted.unmount();
  });
});

// A state action's busy state is the same action mid-flight: the label stays
// drawn and only the leading icon becomes the spinner, so a retry never
// collapses to a ring and the reader can still tell what is running. The
// control announces the wait and admits no press until it clears.
async function mountAction(loading?: boolean) {
  const onPress = vi.fn<() => void>();
  const mounted = await renderWithProviders(
    <StateAction label="Try again" icon={SearchX} onPress={onPress} loading={loading} />
  );
  const button = mounted.renderer.root.findAllByType('Button')[0];
  if (!button) {
    throw new Error('the state action rendered no button');
  }
  const accessibilityState = button.props.accessibilityState as unknown;
  return {
    mounted,
    button,
    onPress,
    busy:
      typeof accessibilityState === 'object' &&
      accessibilityState !== null &&
      'busy' in accessibilityState &&
      accessibilityState.busy === true,
    drawsLabel: mounted.renderer.root.findAllByType('Text').some(node => {
      const { children } = node.props;
      return typeof children === 'string' && children === 'Try again';
    }),
  };
}

describe('StateAction busy', () => {
  it('draws its icon and label and admits the press while it is idle', async () => {
    const { mounted, button, onPress, busy, drawsLabel } = await mountAction();

    expect(mounted.renderer.root.findAllByType(SearchX)).toHaveLength(1);
    expect(mounted.renderer.root.findAllByType('ActivityIndicator')).toHaveLength(0);
    expect(drawsLabel).toBe(true);
    expect(busy).toBe(false);

    const props = button.props as { onPress?: () => void };
    act(() => {
      props.onPress?.();
    });
    expect(onPress).toHaveBeenCalledOnce();
    mounted.unmount();
  });

  it('keeps the label and replaces only the icon while it is busy', async () => {
    const { mounted, button, onPress, busy, drawsLabel } = await mountAction(true);

    expect(mounted.renderer.root.findAllByType(SearchX)).toHaveLength(0);
    expect(mounted.renderer.root.findAllByType('ActivityIndicator')).toHaveLength(1);
    expect(drawsLabel).toBe(true);
    expect(busy).toBe(true);
    // The busy control keeps its face: nothing dims or hides the label.
    expect(String(button.props.className)).not.toContain('opacity');

    const props = button.props as { onPress?: () => void };
    act(() => {
      props.onPress?.();
    });
    expect(onPress).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('paints the mark in the ink of the face the action is showing', async () => {
    // Busy keeps the enabled face, so the spinner takes the label's own ink on
    // the brand fill; the muted ink belongs to the disabled face's muted fill.
    const busyAction = await renderWithProviders(
      <StateAction label="Try again" icon={SearchX} onPress={() => undefined} loading />
    );
    expect(busyAction.renderer.root.findByType('ActivityIndicator').props.color).toBe('#ffffff');
    busyAction.unmount();

    const disabledAction = await renderWithProviders(
      <StateAction label="Try again" icon={SearchX} onPress={() => undefined} disabled />
    );
    expect(disabledAction.renderer.root.findByType(SearchX).props.color).toBe('#777777');
    disabledAction.unmount();
  });
});

// A state slot on a screen that already owns its primary action takes the quiet
// face: the outlined control's ink in the same 48pt frame, so the screen keeps
// one brand-filled primary (DESIGN.md 'one primary action per surface').
describe('StateAction emphasis', () => {
  it('paints the brand fill by default and an outlined control when quiet', async () => {
    const primary = await renderWithProviders(
      <StateAction label="Try again" icon={SearchX} onPress={() => undefined} />
    );
    expect(primary.renderer.root.findByType('Button').props.variant).toBe('default');
    expect(primary.renderer.root.findByType(SearchX).props.color).toBe('#ffffff');
    primary.unmount();

    const quiet = await renderWithProviders(
      <StateAction label="Try again" icon={SearchX} onPress={() => undefined} emphasis="quiet" />
    );
    const button = quiet.renderer.root.findByType('Button');
    expect(button.props.variant).toBe('outline');
    // The outline fill is the card step in dark — the same step the card under
    // this control paints — so the filled neutral separates it.
    expect(String(button.props.className)).toBe('min-h-[48px] dark:bg-secondary-fill');
    expect(quiet.renderer.root.findByType(SearchX).props.color).toBe('#111111');
    quiet.unmount();
  });
});

describe('EmptyState alignment', () => {
  const TITLE = 'No sessions match';

  const alignmentState = (align?: 'start', placement?: 'top') =>
    renderWithProviders(
      <EmptyState
        align={align}
        placement={placement}
        icon={SearchX}
        title={TITLE}
        description="Try a different search term."
        action={createElement('Action')}
      />
    );

  /** The body's root: the view that carries the placement's own air. */
  const body = (mounted: Mounted) =>
    mounted.renderer.root
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'View')
      .at(0);

  /** The body's own stack: the view that carries the form's gap. */
  const stack = (mounted: Mounted) =>
    mounted.renderer.root
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'View')
      .find(node => String(node.props.className).includes('gap-4'));

  const title = (mounted: Mounted) =>
    mounted.renderer.root.findAllByType('Text').find(node => node.props.children === TITLE);

  const texts = (mounted: Mounted) =>
    mounted.renderer.root
      .findAllByType('Text')
      .map(node =>
        node.children.filter((child): child is string => typeof child === 'string').join('')
      );

  let mounted: Mounted | undefined = undefined;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = undefined;
    vi.unstubAllGlobals();
  });

  describe('EmptyState horizontal alignment', () => {
    it('puts the stack and the copy on the start edge when asked', async () => {
      mounted = await alignmentState('start');

      expect(String(stack(mounted)?.props.className)).toContain('items-start');
      // No alignment class: this build drops `text-start`, so the paragraph takes
      // the interface's start edge by default.
      expect(title(mounted)?.props.className).not.toContain('text-center');
      // The copy and the one action stay exactly as the default form draws them.
      expect(texts(mounted)).toContain(TITLE);
      expect(texts(mounted)).toContain('Try a different search term.');
      expect(mounted.renderer.root.findAllByType('Action')).toHaveLength(1);
    });

    it('keeps the centred form when no alignment is given', async () => {
      mounted = await alignmentState();

      expect(String(stack(mounted)?.props.className)).toContain('items-center');
      expect(title(mounted)?.props.className).toContain('text-center');
      expect(texts(mounted)).toContain(TITLE);
    });

    // The top pin is the air a `top` state takes from the surface above it. A
    // state inside a section already has that spacing from the section gap, so
    // the start form takes none and the call site passes no cancelling class.
    it('takes no top pin in the start form', async () => {
      const start = await alignmentState('start', 'top');
      expect(String(body(start)?.props.className)).not.toContain('pt-16');
      start.unmount();
      mounted = undefined;

      mounted = await alignmentState(undefined, 'top');
      expect(String(body(mounted)?.props.className)).toContain('pt-16');
    });
  });
});
